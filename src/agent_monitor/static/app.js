// agent-monitor dashboard. Vanilla JS, no build step.
//
// Data flow:
//   1. Open an EventSource on /stream. Every time it (re)connects, reload
//      /agents, so nothing missed while disconnected is lost.
//   2. Each "agent_event" message carries the new event and the session's
//      updated summary: update that session's stage and, if its timeline is
//      open, add the event.
//   3. Reload /agents every 30 s anyway: "stale" is computed by the server
//      when asked, and a silent session sends no events to trigger it.
//
// Rendering: one element per session. A live session is a "stage" (the main
// agent on the left, its subagents on the right, flows between them); a
// session at rest (finished, idle or ended, with nothing running) folds into
// a compact row under "At rest". Elements and nodes are created once and
// updated in place (keyed by session_id / agent_id); rebuilding them on
// every event would restart their CSS animations.
//
// Connectors are an SVG drawn behind the nodes. The nodes are laid out by CSS
// grid, so the line ends are measured (getBoundingClientRect) and redrawn
// whenever a stage changes or resizes.
//
// Animation: while a subagent runs, dashes stream along its flow and light
// "packets" travel from the main agent to it (CSS offset-path along the
// same curve). One-off moments only play for changes seen live (from the
// stream): a page load, the 30 s refresh or a reconnect paints the current
// state directly, so nothing "replays". A subagent starting draws its flow;
// when it stops a packet travels back to the main agent and the node fades.
// That only says who delegated to whom and when it finished: hooks don't
// tell us what a subagent returned.
//
// What an agent is doing (its "activity") is decided by the server; this
// file only maps activity names to labels.
//
// Life on the nodes: every agent has a small face (an SVG visor) whose eyes
// follow its activity, purely in CSS: they scan while researching, look
// down while coding, look towards the subagents while delegating, doze when
// stale, smile when done. A bubble under it says what the running tool works
// on (the server's `detail`: a file, a command, a search), typed out when it
// changes live. The turn strip counts what the current turn has done.
// Moments, again only for changes seen live: a finished turn lingers on its
// stage for a few seconds and celebrates before folding into "At rest"; a
// failed step makes its node flinch. Optional sounds (off by default) mark
// the same moments.
//
// SECURITY: payloads contain prompts, commands and code we don't control.
// All text goes into the page through textContent, never parsed as HTML,
// so a prompt containing <script> is shown, not executed.
// (tests/test_dashboard.py fails if any HTML-parsing API appears here.)

"use strict";

const REFRESH_INTERVAL_MS = 30_000;
const CLOCK_INTERVAL_MS = 10_000;
const RECONNECT_DELAY_MS = 5_000;
const DETAIL_MAX_LENGTH = 160;
const MAX_DONE_VISIBLE = 4; // older finished subagents collapse into "+N done"
const SVG_NS = "http://www.w3.org/2000/svg";
const FADE_AFTER_MS = 6_000; // a finished subagent dims this long after it is seen finishing
const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
// Packets ride the flow with offset-path; without it they are simply left out.
const PACKETS = CSS.supports("offset-path", "path('M 0 0 L 1 1')");
const PACKETS_PER_FLOW = 2;
const LINGER_MS = 5_000; // a turn seen finishing stays on its stage this long
const ENDED_EXIT_MS = 1_400; // an ending main agent walks out the door before folding
const TYPE_MAX_CHARS = 48; // the typing effect never runs longer than this
const SOUND_KEY = "agent-monitor:sound";
const VIEW_KEY = "agent-monitor:view";
const SOUND_GAP_MS = 400; // at most one cue in this window

const ACTIVITY_LABELS = {
  idle: "Idle",
  finished: "Finished",
  thinking: "Thinking",
  researching: "Researching",
  coding: "Coding",
  running: "Running",
  delegating: "Delegating",
  working: "Working",
  waiting_input: "Waiting for you",
  stale: "Stale",
  ended: "Ended",
};

// Stage order, most urgent first. Sessions only move when their urgency
// changes (moving a node restarts its animations), not on every event.
const URGENCY = {
  waiting_input: 0,
  stale: 1,
  thinking: 2,
  researching: 2,
  coding: 2,
  running: 2,
  delegating: 2,
  working: 2,
  finished: 3,
  idle: 4,
  ended: 5,
};
const BASE_TITLE = document.title;
// Top bar summary: what each chip counts, and its keyboard shortcut.
const SUMMARY = [
  { kind: "waiting", label: "waiting", key: "w", matches: (a) => a.activity === "waiting_input" },
  { kind: "failed", label: "failed", key: "f", matches: (a) => a.failed_steps > 0 },
  { kind: "stale", label: "stale", key: null, matches: (a) => a.activity === "stale" },
  { kind: "working", label: "working", key: null, matches: (a) => URGENCY[a.activity] === 2 },
  { kind: "finished", label: "finished", key: null, matches: (a) => a.activity === "finished" },
];
const TARGET_HIGHLIGHT_MS = 1_500;

// Activities of a session with nothing left to watch.
const AT_REST = new Set(["finished", "idle", "ended"]);
// Matches the CSS breakpoint: above it the timeline is a side drawer that
// leaves the overview usable; below it, a modal full-screen sheet.
const wideScreen = window.matchMedia("(min-width: 900px)");

const state = {
  view: "flow", // "flow" | "office"
  agents: new Map(), // session_id -> AgentSummary
  stages: new Map(), // session_id -> stage DOM refs (see createStage)
  selected: null, // session_id whose timeline is open
  events: [], // timeline of the selected session, oldest first
  reopening: false, // the dialog is being reopened in another form
  jumps: {}, // summary kind -> index of the last session jumped to
  focusFailure: false, // once the timeline loads, show its latest failure
};

const dom = {
  viewSwitch: document.getElementById("view-switch"),
  connection: document.getElementById("connection"),
  empty: document.getElementById("empty"),
  agentList: document.getElementById("agent-list"),
  liveEmpty: document.getElementById("live-empty"),
  restSection: document.getElementById("rest"),
  restList: document.getElementById("rest-list"),
  restToggle: document.getElementById("rest-toggle"),
  restCount: document.getElementById("rest-count"),
  summary: document.getElementById("summary"),
  timeline: document.getElementById("timeline"),
  timelineTitle: document.getElementById("timeline-title"),
  timelineSubject: document.getElementById("timeline-subject"),
  eventList: document.getElementById("event-list"),
  closeTimeline: document.getElementById("close-timeline"),
  announcer: document.getElementById("announcer"),
  soundToggle: document.getElementById("sound-toggle"),
};

// ---- Pure helpers ---------------------------------------------------------

/** Create an element. Text is always set with textContent (XSS-safe). */
function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

/** Create an SVG element (SVG needs its namespace; still no HTML parsing). */
function svgEl(tag, className) {
  const node = document.createElementNS(SVG_NS, tag);
  if (className) node.setAttribute("class", className);
  return node;
}

/**
 * A horizontal S-curve from point a to point b, as SVG path data. The
 * control points sit halfway across, so the line leaves and arrives level.
 * connectorPath(b, a) is the same curve walked the other way.
 */
function connectorPath(a, b) {
  const midX = (a.x + b.x) / 2;
  return `M ${a.x} ${a.y} C ${midX} ${a.y}, ${midX} ${b.y}, ${b.x} ${b.y}`;
}

/** Last folder of a path, for both "/a/b" and "C:\\a\\b". */
function projectName(cwd) {
  if (!cwd) return "unknown project";
  const parts = cwd.split(/[\\/]/).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : cwd;
}

function shortId(id) {
  return id.slice(0, 8);
}

function formatModelBadge(provider, model) {
  const p = typeof provider === "string" ? provider.trim() : "";
  let m = typeof model === "string" ? model.trim() : "";
  if (p === "claude" && m.startsWith("claude-")) {
    m = m.slice("claude-".length);
  } else if (p === "opencode" && m.startsWith("opencode/")) {
    m = m.slice("opencode/".length);
  }
  if (p && m) return `${p} · ${m}`;
  return p || m || "";
}

function activityLabel(activity) {
  return ACTIVITY_LABELS[activity] || activity;
}

function relativeTime(iso, now = Date.now()) {
  const seconds = Math.max(0, Math.round((now - new Date(iso).getTime()) / 1000));
  if (seconds < 10) return "just now";
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  return `${Math.round(hours / 24)} d ago`;
}

/** "42s", "4m 05s", "1h 07m": how long a turn has been going. */
function formatDuration(ms) {
  if (!Number.isFinite(ms)) return ""; // a malformed timestamp: say nothing
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${String(seconds % 60).padStart(2, "0")}s`;
  return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, "0")}m`;
}

/** A path's last two parts: "static/app.js" for "C:\\repo\\static\\app.js". */
function shortPath(path) {
  const parts = path.split(/[\\/]/).filter(Boolean);
  return parts.slice(-2).join("/") || path;
}

/**
 * Whether a detail is a file path worth shortening. Only clear path shapes:
 * absolute ("/a", "C:\a", "\\server"), home or relative ("~/a", "./a"), or a
 * bare "dir/file.ext". Spaces are fine in the first group; URLs and search
 * patterns ("\bfoo\b", "src/**\/*.py") are left alone.
 */
function looksLikePath(detail) {
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(detail)) return false; // a URL
  if (/^([a-z]:[\\/]|\\\\|\/|~[\\/]|\.\.?[\\/])/i.test(detail)) return true;
  return /^[\w.-]+(\/[\w.-]+)+$/.test(detail);
}

/**
 * The bubble's text for a tool's `detail`: commands read like a prompt,
 * paths keep only their tail (the full value goes in the tooltip).
 */
function bubbleText(detail, activity) {
  if (!detail) return "";
  if (activity === "running") return `$ ${detail}`;
  return looksLikePath(detail) ? shortPath(detail) : detail;
}

// Turn counters, in the order they read: "3 files · 12 commands".
const TURN_COUNTS = [
  { key: "files", one: "file", many: "files" },
  { key: "commands", one: "command", many: "commands" },
  { key: "searches", one: "search", many: "searches" },
  { key: "subagents", one: "subagent", many: "subagents" },
];

function countLabel({ one, many }, value) {
  return value === 1 ? one : many;
}

/** How long the turn took (or has taken so far), or "" with no turn. */
function turnDuration(turn, now = Date.now()) {
  if (!turn?.started_at) return "";
  const end = turn.ended_at ? new Date(turn.ended_at).getTime() : now;
  return formatDuration(end - new Date(turn.started_at).getTime());
}

/**
 * ["4m 12s", "6 files", "2 commands"]: a finished turn in a few words.
 * Subagents are left out: the rest row already names them ("Explore done").
 */
function turnRecap(turn) {
  if (!turn?.started_at || !turn.ended_at) return [];
  const parts = [turnDuration(turn)].filter(Boolean);
  for (const count of TURN_COUNTS) {
    if (count.key === "subagents") continue;
    const value = turn[count.key];
    if (value) parts.push(`${value} ${countLabel(count, value)}`);
  }
  return parts;
}

function clockTime(iso) {
  return new Date(iso).toLocaleTimeString([], { hour12: false });
}

/** Collapse whitespace and cut long text to one readable line. */
function oneLine(text, max = DETAIL_MAX_LENGTH) {
  if (text === undefined || text === null) return "";
  const flat = String(text).replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/** The most useful single field of a tool's input. */
function toolDetail(toolInput) {
  const input = toolInput || {};
  const keys = [
    "command",
    "CommandLine",
    "file_path",
    "path",
    "Path",
    "pattern",
    "url",
    "query",
    "description",
    "prompt",
  ];
  for (const key of keys) {
    if (typeof input[key] === "string" && input[key]) return input[key];
  }
  return "";
}

/** One line describing an event, or "" if there is nothing useful to say. */
function eventDetail(event) {
  const p = event.payload || {};
  switch (event.hook_event_name) {
    case "PreToolUse":
    case "PostToolUse":
    case "PostToolUseFailure":
      return oneLine(toolDetail(p.tool_input));
    case "UserPromptSubmit":
      return oneLine(p.prompt);
    case "Notification":
      return oneLine(p.message);
    case "Stop":
    case "SubagentStop":
      return oneLine(p.last_assistant_message);
    case "SessionStart":
      return oneLine(p.source);
    case "SessionEnd":
      return oneLine(p.reason);
    default:
      return "";
  }
}

// What each hook event means, in words. Unknown events show their raw name.
const EVENT_LABELS = {
  SessionStart: "Session started",
  ThreadMetadataUpdated: "Thread updated",
  UserPromptSubmit: "You asked",
  PreToolUse: "Tool started",
  PostToolUse: "Tool finished",
  PostToolUseFailure: "Tool failed",
  Stop: "Finished its turn",
  SubagentStart: "Subagent started",
  SubagentStop: "Subagent finished",
  SessionEnd: "Session ended",
};

const NOTIFICATION_LABELS = {
  permission_prompt: "Needs your permission",
  idle_prompt: "Waiting for your input",
};

/** A plain-language label for an event. */
function eventLabel(event) {
  if (event.hook_event_name === "Notification") {
    return NOTIFICATION_LABELS[event.payload?.notification_type] || "Notification";
  }
  return EVENT_LABELS[event.hook_event_name] || event.hook_event_name;
}

/** Visual category of an event, used for the timeline's left border. */
function eventKind(name) {
  if (name === "UserPromptSubmit") return "prompt";
  if (name === "PostToolUseFailure") return "error";
  if (name === "Notification") return "attention";
  if (name.endsWith("ToolUse")) return "tool";
  return "lifecycle";
}

/** Most urgent first (see URGENCY), then newest session first. */
function byStageOrder(a, b) {
  const urgency = (URGENCY[a.activity] ?? 4) - (URGENCY[b.activity] ?? 4);
  return urgency || new Date(b.started_at) - new Date(a.started_at);
}

/** A subagent still at work. A stale one never sent its end event (it may
 * have been cut off or imported without one), so it no longer counts. */
function isRunning(sub) {
  return sub.status === "running" && sub.activity !== "stale";
}

/**
 * A session moves to "At rest" once nothing in it is running, unless it was
 * just seen finishing: then it lingers on its stage for its moment.
 */
function isAtRest(agent) {
  if ((state.stages.get(agent.session_id)?.lingerUntil ?? 0) > Date.now()) return false;
  return AT_REST.has(agent.activity) && !agent.subagents.some(isRunning);
}

/** "Finished · 4m 12s · 6 files · Explore done": the state line of a row at rest. */
function restState(agent) {
  const parts = [activityLabel(agent.activity)];
  if (agent.activity === "finished") parts.push(...turnRecap(agent.turn));
  const done = agent.subagents.filter((s) => s.status === "done").map((s) => s.agent_type);
  // Names only while they fit on one line; T3 Code names are whole task titles.
  const names = done.filter(Boolean);
  if (done.length > 2 || names.join(", ").length > 40) parts.push(`${done.length} subagents done`);
  else if (done.length) parts.push(`${names.join(", ") || "subagents"} done`);
  const stale = agent.subagents.filter((s) => s.activity === "stale").length;
  if (stale) parts.push(`${stale} stale`);
  return parts.join(" · ");
}

/** "agent-monitor", or "(2) waiting · agent-monitor" when sessions need you. */
function pageTitle(agents) {
  const waiting = agents.filter((agent) => agent.activity === "waiting_input").length;
  return waiting ? `(${waiting}) waiting · ${BASE_TITLE}` : BASE_TITLE;
}

/** Say something to screen readers without moving focus. */
function announce(message) {
  dom.announcer.textContent = message;
}

// ---- Faces, bubbles and the turn strip --------------------------------------

/** Set several attributes at once (SVG shapes take many). */
function setAttrs(node, attrs) {
  for (const [name, value] of Object.entries(attrs)) node.setAttribute(name, value);
  return node;
}

/**
 * An agent's face: a small visor. Every expression is drawn up front and
 * CSS shows the one that fits the node's activity (see "Faces" in
 * styles.css), so changing state never rebuilds the SVG.
 */
function createFace() {
  const face = setAttrs(svgEl("svg", "face"), { viewBox: "0 0 32 32" });
  face.setAttribute("aria-hidden", "true"); // the activity word says it in text
  // Eyes: the group moves (where it looks), each eye blinks on its own.
  const eyes = svgEl("g", "face-eyes");
  for (const x of [10, 18]) {
    eyes.append(setAttrs(svgEl("rect", "eye"), { x, y: 14, width: 4, height: 6, rx: 2 }));
  }
  face.append(
    setAttrs(svgEl("path", "face-antenna"), { d: "M16 7V4" }),
    setAttrs(svgEl("circle", "face-bulb"), { cx: 16, cy: 3, r: 1.9 }),
    setAttrs(svgEl("rect", "face-head"), { x: 3.5, y: 7, width: 25, height: 20, rx: 7 }),
    eyes,
    setAttrs(svgEl("path", "face-happy"), { d: "M9.5 18.5q2.5-4 5 0M17.5 18.5q2.5-4 5 0" }),
    setAttrs(svgEl("path", "face-closed"), { d: "M10 17.5h4.5M17.5 17.5H22" }),
    setAttrs(svgEl("path", "face-crossed"), { d: "M10 15l4 4m0-4-4 4m8-4 4 4m0-4-4 4" }),
    setAttrs(svgEl("path", "face-zz"), { d: "M25 0h4l-4 4h4" }),
  );
  return face;
}

function createBubble() {
  const bubble = el("p", "bubble");
  const text = el("span", "bubble-text");
  bubble.append(text);
  bubble.hidden = true;
  return { bubble, text, value: "" };
}

/** Show what the agent works on; type it out when the change is seen live. */
function updateBubble(refs, detail, activity, animate) {
  const text = bubbleText(detail, activity);
  refs.bubble.hidden = !text;
  refs.bubble.title = detail || "";
  if (text === refs.value) return;
  refs.value = text;
  refs.text.textContent = text;
  if (animate && text && !reducedMotion.matches) {
    refs.text.style.setProperty("--chars", Math.min(text.length, TYPE_MAX_CHARS));
    playOnce(refs.text, "is-typing");
  }
}

function createTurnStrip() {
  const strip = el("p", "turn");
  strip.hidden = true;
  const clock = el("span", "turn-clock");
  const clockLabel = el("span", "turn-label", "Turn");
  const clockValue = el("span", "turn-time");
  clock.append(clockLabel, " ", clockValue);
  strip.append(clock);
  const counts = new Map();
  for (const count of TURN_COUNTS) {
    const item = el("span", "count");
    const value = el("span", "count-value");
    const label = el("span", "count-label");
    item.append(value, " ", label);
    item.hidden = true;
    strip.append(item);
    counts.set(count.key, { item, value, label, shown: 0 });
  }
  return { strip, clock, clockLabel, clockValue, counts };
}

function updateTurnStrip(refs, turn, animate) {
  const counted = TURN_COUNTS.some(({ key }) => turn?.[key] > 0);
  // No prompt seen (monitor started mid-session): counts, but no clock.
  refs.strip.hidden = !turn?.started_at && !counted;
  if (refs.strip.hidden) return;
  const done = Boolean(turn.ended_at);
  refs.strip.classList.toggle("is-done", done);
  refs.clock.hidden = !turn.started_at;
  refs.clockLabel.textContent = done ? "Done in" : "Turn";
  // The 1 s ticker keeps a running clock current (see tickTurnClocks).
  if (turn.started_at) refs.clockValue.dataset.start = turn.started_at;
  else delete refs.clockValue.dataset.start;
  refs.clockValue.dataset.end = turn.ended_at || "";
  refs.clockValue.textContent = turnDuration(turn);
  for (const count of TURN_COUNTS) {
    const entry = refs.counts.get(count.key);
    const value = turn[count.key] || 0;
    entry.item.hidden = value === 0;
    entry.value.textContent = value;
    entry.label.textContent = countLabel(count, value);
    if (animate && value > entry.shown && !reducedMotion.matches) {
      playOnce(entry.value, "is-ticking");
    }
    entry.shown = value;
  }
}

/** Keep running turn clocks current between events. */
function tickTurnClocks() {
  const now = Date.now();
  for (const node of document.querySelectorAll("#agent-list .turn-time[data-start]")) {
    if (node.dataset.end) continue;
    node.textContent = formatDuration(now - new Date(node.dataset.start).getTime());
  }
}

// ---- Sound (optional, off by default) --------------------------------------

// Each cue is a few short tones: [frequency Hz, start s]. Rising means
// done, two equal notes mean "look here", falling means something failed.
const CUES = {
  finished: [
    [660, 0],
    [990, 0.09],
  ],
  waiting: [
    [880, 0],
    [880, 0.17],
  ],
  failure: [
    [330, 0],
    [220, 0.11],
  ],
};

const sound = { enabled: false, context: null, lastAt: -Infinity };

function readSoundPreference() {
  try {
    return localStorage.getItem(SOUND_KEY) === "on";
  } catch {
    return false; // storage blocked: sound simply starts off
  }
}

function writeSoundPreference(enabled) {
  try {
    localStorage.setItem(SOUND_KEY, enabled ? "on" : "off");
  } catch {
    // Not remembered across reloads; nothing else depends on it.
  }
}

/**
 * Create or wake the audio context. Only call it from a user gesture:
 * browsers keep audio suspended until one.
 */
function unlockAudio() {
  if (!sound.context && window.AudioContext) sound.context = new AudioContext();
  if (sound.context?.state === "suspended") return sound.context.resume();
  return Promise.resolve();
}

function playCue(name) {
  if (!sound.enabled) return;
  // Not unlocked yet: skip the cue. Scheduling it on a suspended context
  // would queue it, and every queued cue would sound at once on unlock.
  const context = sound.context;
  if (context?.state !== "running") return;
  const now = performance.now();
  if (now - sound.lastAt < SOUND_GAP_MS) return; // a burst of events: one cue
  sound.lastAt = now;
  for (const [frequency, start] of CUES[name]) {
    const at = context.currentTime + start;
    const osc = context.createOscillator();
    const gain = context.createGain();
    osc.type = "sine";
    osc.frequency.value = frequency;
    gain.gain.setValueAtTime(0, at);
    gain.gain.linearRampToValueAtTime(0.07, at + 0.012);
    gain.gain.exponentialRampToValueAtTime(0.0001, at + 0.22);
    osc.connect(gain).connect(context.destination);
    osc.start(at);
    osc.stop(at + 0.25);
  }
}

function setSound(enabled) {
  sound.enabled = enabled;
  dom.soundToggle.setAttribute("aria-pressed", String(enabled));
  dom.soundToggle.title = enabled ? "Sounds on" : "Sounds off";
}

// ---- Office pixel art & view switcher --------------------------------------

function readViewPreference() {
  try {
    return localStorage.getItem(VIEW_KEY) === "office" ? "office" : "flow";
  } catch {
    return "flow";
  }
}

function writeViewPreference(view) {
  try {
    localStorage.setItem(VIEW_KEY, view);
  } catch {
    // storage unavailable; current session still switches views normally
  }
}

function stopAllOfficeWalkers() {
  for (const stage of state.stages.values()) cancelOfficeWalkers(stage);
  for (const agent of state.agents.values()) {
    const stage = state.stages.get(agent.session_id);
    if (stage) collapseDone(stage, agent.subagents);
  }
}

function setView(view, remember = false) {
  const next = view === "office" ? "office" : "flow";
  state.view = next;
  document.body.dataset.view = next;
  for (const button of dom.viewSwitch.querySelectorAll(".view-btn")) {
    button.setAttribute("aria-pressed", String(button.dataset.view === next));
  }
  if (remember) writeViewPreference(next);
  if (next === "flow") {
    let endedSkipped = false;
    for (const stage of state.stages.values()) {
      if (stage.activity === "ended" && stage.lingerUntil > 0) {
        stage.lingerUntil = 0;
        clearTimeout(stage.lingerTimer);
        endedSkipped = true;
      }
    }
    stopAllOfficeWalkers();
    if (endedSkipped) renderAgents();
    for (const agent of state.agents.values()) {
      const stage = state.stages.get(agent.session_id);
      if (!isAtRest(agent) && stage) drawLinks(stage);
    }
  }
}

function canAnimateOffice() {
  return state.view === "office" && !reducedMotion.matches && !document.hidden;
}

function syncVisibilityPause() {
  const paused = document.hidden;
  document.body.classList.toggle("is-paused", paused);
  if (paused) stopAllOfficeWalkers();
}

function pxRect(x, y, width, height, fill, className) {
  return setAttrs(svgEl("rect", className), { x, y, width, height, fill });
}

function appendPixelX(group, x, y, fill = "var(--fail)") {
  for (const [dx, dy] of [
    [0, 0],
    [2, 0],
    [1, 1],
    [0, 2],
    [2, 2],
  ]) {
    group.append(pxRect(x + dx, y + dy, 1, 1, fill));
  }
}

/**
 * Draw one seated pixel-art avatar pose with matching normal and crossed
 * visor eyes so failure markers swap cleanly via CSS without rebuilding SVG.
 */
function createSeatedPose(className, opts = {}) {
  const {
    headY = 8,
    visorX = 24,
    visorW = 8,
    eyeLX = 25,
    eyeRX = 29,
    eyeY = headY + 3,
    eyeH = 2,
    eyeFill = "var(--act)",
    leftArm = [19, 19, 3, 7, "var(--suit)"],
    rightArm = [34, 19, 3, 7, "var(--suit)"],
    extra = [],
    wrapAnim = null,
  } = opts;
  const root = svgEl("g", `px-pose ${className}`);
  const body = wrapAnim ? svgEl("g", wrapAnim) : root;
  const torsoY = headY + 8;

  const eyes = svgEl("g", "px-eyes");
  eyes.append(pxRect(eyeLX, eyeY, 2, eyeH, eyeFill), pxRect(eyeRX, eyeY, 2, eyeH, eyeFill));

  const eyesX = svgEl("g", "px-eyes-x");
  const xStart = visorX === 26 ? 26 : 24;
  const xGap = visorW <= 7 ? 4 : 5;
  appendPixelX(eyesX, xStart, headY + 2);
  appendPixelX(eyesX, xStart + xGap, headY + 2);

  body.append(
    pxRect(23, headY, 10, 8, "var(--suit)"),
    pxRect(visorX, headY + 2, visorW, 4, "var(--screen-bg)"),
    eyes,
    eyesX,
    pxRect(22, torsoY, 12, 26 - torsoY, "var(--suit-shade)"),
    pxRect(24, torsoY + 1, 8, Math.max(4, 24 - torsoY), "var(--suit)"),
  );
  if (leftArm) body.append(pxRect(...leftArm));
  if (rightArm) body.append(pxRect(...rightArm));
  for (const node of extra) body.append(node);
  if (wrapAnim) root.append(body);
  return root;
}

/**
 * Single pixel-art SVG scene per desk. All pose, lamp, monitor, and prop
 * layers live inside it and switch through CSS [data-activity] rules.
 */
function createDeskScene({ hasLamp }) {
  const scene = setAttrs(svgEl("svg", "pixel-scene"), {
    viewBox: "0 0 56 42",
    "shape-rendering": "crispEdges",
  });
  scene.setAttribute("aria-hidden", "true");

  // Shared chair behind the avatar.
  scene.append(pxRect(21, 18, 14, 10, "var(--desk-edge)", "px-chair"));

  // Optional desk lamp (main agent only).
  if (hasLamp) {
    const lamp = svgEl("g", "px-lamp");
    lamp.append(
      pxRect(6, 25, 4, 2, "var(--desk-edge)"),
      pxRect(7, 19, 2, 6, "var(--muted)"),
      pxRect(7, 17, 5, 2, "var(--act)", "px-lamp-on"),
      pxRect(7, 17, 5, 2, "var(--rest)", "px-lamp-off"),
    );
    scene.append(lamp);
  }

  // Think cloud and raised arms built via svgEl helpers.
  const thinkCloud = svgEl("g", "anim-think");
  thinkCloud.append(
    pxRect(35, 10, 2, 2, "var(--busy)"),
    pxRect(38, 7, 3, 2, "var(--busy)"),
    pxRect(40, 2, 10, 5, "var(--busy)"),
    pxRect(42, 4, 6, 1, "var(--screen-bg)"),
  );

  const waveArm = svgEl("g", "anim-wave");
  waveArm.append(pxRect(35, 4, 3, 12, "var(--wait)"), pxRect(34, 2, 5, 3, "var(--skin)"));

  const staleZ = svgEl("g", "anim-zzz");
  staleZ.append(
    pxRect(36, 8, 5, 1, "var(--fail)"),
    pxRect(39, 9, 1, 1, "var(--fail)"),
    pxRect(38, 10, 1, 1, "var(--fail)"),
    pxRect(37, 11, 1, 1, "var(--fail)"),
    pxRect(36, 12, 5, 1, "var(--fail)"),
  );

  const stalePose = svgEl("g", "px-pose pose-stale");
  stalePose.append(
    staleZ,
    pxRect(20, 22, 16, 5, "var(--suit-shade)"),
    pxRect(22, 18, 11, 7, "var(--suit)"),
    pxRect(23, 20, 9, 3, "var(--screen-bg)"),
    pxRect(24, 21, 3, 1, "var(--fail)"),
    pxRect(28, 21, 3, 1, "var(--fail)"),
  );

  const flinchPose = createSeatedPose("pose-flinch", {
    headY: 8,
    leftArm: [18, 15, 3, 7, "var(--fail)"],
    rightArm: [35, 15, 3, 7, "var(--fail)"],
  });

  scene.append(
    createSeatedPose("pose-coding", {
      headY: 9,
      eyeY: 14,
      eyeH: 1,
      leftArm: null,
      rightArm: null,
    }),
    createSeatedPose("pose-researching", {
      eyeY: 11,
      leftArm: [19, 19, 3, 6, "var(--suit)"],
      rightArm: [34, 19, 3, 6, "var(--suit)"],
    }),
    createSeatedPose("pose-running", {
      eyeLX: 26,
      eyeRX: 30,
      eyeY: 11,
      eyeH: 1,
    }),
    createSeatedPose("pose-thinking", {
      extra: [pxRect(29, 15, 4, 2, "var(--skin)"), thinkCloud],
    }),
    createSeatedPose("pose-delegating", {
      visorX: 26,
      visorW: 7,
      eyeLX: 28,
      eyeRX: 31,
      leftArm: [19, 19, 3, 7, "var(--suit)"],
      rightArm: [34, 17, 6, 3, "var(--busy)"],
    }),
    createSeatedPose("pose-working"),
    createSeatedPose("pose-waiting", {
      eyeFill: "var(--wait)",
      rightArm: null,
      extra: [waveArm],
    }),
    stalePose,
    createSeatedPose("pose-finished", {
      eyeFill: "var(--done)",
      leftArm: [17, 6, 3, 11, "var(--done)"],
      rightArm: [36, 6, 3, 11, "var(--done)"],
      extra: [pxRect(16, 4, 4, 2, "var(--skin)"), pxRect(36, 4, 4, 2, "var(--skin)")],
      wrapAnim: "anim-stretch",
    }),
    createSeatedPose("pose-idle", {
      eyeY: 11,
      eyeH: 1,
      eyeFill: "var(--muted)",
    }),
    svgEl("g", "px-pose pose-ended"),
    flinchPose,
  );

  // Desk surface and legs.
  scene.append(
    pxRect(4, 27, 48, 4, "var(--desk-top)"),
    pxRect(4, 31, 48, 3, "var(--desk)"),
    pxRect(7, 34, 3, 7, "var(--desk-edge)"),
    pxRect(46, 34, 3, 7, "var(--desk-edge)"),
  );

  // Right monitor (default for all poses except delegating).
  const monRight = svgEl("g", "px-monitor-right");
  monRight.append(
    pxRect(39, 17, 12, 9, "var(--desk-edge)"),
    pxRect(40, 18, 10, 7, "var(--screen-bg)"),
    pxRect(43, 26, 4, 1, "var(--muted)"),
  );
  const scrDefault = svgEl("g", "px-scr scr-default");
  scrDefault.append(pxRect(42, 21, 6, 1, "var(--act)"));
  const scrCode = svgEl("g", "px-scr scr-code");
  scrCode.append(pxRect(41, 20, 5, 1, "var(--busy)"), pxRect(41, 22, 7, 1, "var(--done)"));
  const scrTerm = svgEl("g", "px-scr scr-term");
  scrTerm.append(
    pxRect(41, 20, 4, 1, "var(--busy)"),
    pxRect(41, 22, 5, 1, "var(--muted)"),
    pxRect(47, 22, 1, 2, "var(--busy)", "anim-cursor"),
  );
  const scrDone = svgEl("g", "px-scr scr-done");
  scrDone.append(
    pxRect(42, 22, 1, 1, "var(--done)"),
    pxRect(43, 23, 1, 1, "var(--done)"),
    pxRect(44, 22, 1, 1, "var(--done)"),
    pxRect(45, 21, 1, 1, "var(--done)"),
    pxRect(46, 20, 1, 1, "var(--done)"),
  );
  const scrOff = svgEl("g", "px-scr scr-off");
  scrOff.append(pxRect(40, 18, 10, 7, "var(--bg)"));
  const scrFail = svgEl("g", "px-scr scr-fail");
  scrFail.append(pxRect(41, 20, 8, 1, "var(--fail)"), pxRect(41, 22, 5, 1, "var(--fail)"));
  monRight.append(scrDefault, scrCode, scrTerm, scrDone, scrOff, scrFail);

  // Left monitor when main agent turns right to delegate.
  const monLeft = svgEl("g", "px-monitor-left");
  const scrLeftOk = svgEl("g", "px-scr scr-left-ok");
  scrLeftOk.append(pxRect(14, 21, 4, 1, "var(--busy)"));
  const scrLeftFail = svgEl("g", "px-scr scr-fail");
  scrLeftFail.append(pxRect(13, 20, 6, 1, "var(--fail)"), pxRect(13, 22, 4, 1, "var(--fail)"));
  monLeft.append(
    pxRect(11, 18, 10, 8, "var(--desk-edge)"),
    pxRect(12, 19, 8, 6, "var(--screen-bg)"),
    pxRect(14, 26, 4, 1, "var(--muted)"),
    scrLeftOk,
    scrLeftFail,
  );

  // Foreground desk props per activity.
  const propCoding = svgEl("g", "px-prop prop-coding");
  propCoding.append(
    pxRect(21, 26, 14, 2, "var(--muted)"),
    pxRect(21, 23, 4, 3, "var(--busy)", "anim-type-l"),
    pxRect(31, 23, 4, 3, "var(--busy)", "anim-type-r"),
  );

  const propResearching = svgEl("g", "px-prop prop-researching");
  propResearching.append(
    pxRect(18, 24, 8, 4, "var(--paper)"),
    pxRect(27, 24, 8, 4, "var(--paper)"),
    pxRect(26, 24, 1, 4, "var(--busy)"),
    pxRect(26, 22, 4, 3, "var(--busy)", "anim-page"),
  );

  const propWorking = svgEl("g", "px-prop prop-working");
  propWorking.append(
    pxRect(21, 25, 14, 2, "var(--desk-edge)"),
    pxRect(23, 25, 4, 1, "var(--busy)", "anim-work"),
    pxRect(29, 25, 4, 1, "var(--done)"),
  );

  scene.append(monRight, monLeft, propCoding, propResearching, propWorking);
  return scene;
}

function createDoorBay() {
  const bay = el("div", "door-bay");
  bay.setAttribute("aria-hidden", "true");
  const svg = setAttrs(svgEl("svg", "door-svg"), {
    viewBox: "0 0 20 38",
    "shape-rendering": "crispEdges",
  });
  svg.append(
    pxRect(2, 2, 16, 34, "var(--desk-edge)"),
    pxRect(4, 4, 12, 32, "var(--desk)"),
    pxRect(6, 6, 8, 10, "var(--floor)", "door-glass"),
    pxRect(13, 20, 2, 2, "var(--muted)", "door-knob"),
  );
  bay.append(svg, el("span", "door-label", "Door"));
  return bay;
}

/**
 * Pixel-art walking agent sprite. When carrying a result, the paper sheet is
 * strictly blank: hooks never report what data a subagent returned.
 */
function createWalkerSprite(accentVar, carryingPaper = false) {
  const walker = el("div", carryingPaper ? "office-walker is-carrying-paper" : "office-walker");
  const svg = setAttrs(svgEl("svg"), {
    viewBox: "0 0 22 22",
    "shape-rendering": "crispEdges",
  });
  const flip = svgEl("g", "walker-flip");
  const body = svgEl("g", "anim-walk");
  const paper = svgEl("g", "walker-paper");
  paper.append(
    pxRect(1, 7, 6, 8, "var(--desk-edge)"),
    pxRect(2, 8, 4, 6, "var(--paper)"),
    pxRect(5, 8, 1, 1, "var(--desk-edge)"),
  );
  body.append(
    paper,
    pxRect(7, 2, 8, 6, "var(--suit)"),
    pxRect(7, 4, 6, 3, "var(--screen-bg)"),
    pxRect(8, 5, 2, 1, accentVar),
    pxRect(11, 5, 2, 1, accentVar),
    pxRect(7, 8, 7, 7, "var(--suit-shade)"),
    pxRect(5, 10, 3, 2, "var(--suit)"),
    pxRect(8, 15, 2, 5, "var(--suit)", "anim-step-l"),
    pxRect(11, 15, 2, 5, "var(--suit)", "anim-step-r"),
  );
  flip.append(body);
  svg.append(flip);
  walker.append(svg);
  return walker;
}

function officePoint(room, target, xBias = 0.5) {
  const roomRect = room.getBoundingClientRect();
  const targetRect = target.getBoundingClientRect();
  if (roomRect.width === 0 || targetRect.width === 0) return null;
  return {
    x: targetRect.left - roomRect.left + targetRect.width * xBias - 22,
    y: targetRect.top - roomRect.top + targetRect.height / 2 - 22,
  };
}

function setWalkerMove(walker, from, to, fromOp = 1, toOp = 1) {
  walker.style.setProperty("--from-x", `${from.x.toFixed(1)}px`);
  walker.style.setProperty("--from-y", `${from.y.toFixed(1)}px`);
  walker.style.setProperty("--to-x", `${to.x.toFixed(1)}px`);
  walker.style.setProperty("--to-y", `${to.y.toFixed(1)}px`);
  walker.style.setProperty("--from-op", String(fromOp));
  walker.style.setProperty("--to-op", String(toOp));
  walker.classList.toggle("is-facing-right", to.x > from.x);
}

function adjustDoorCount(stage, kind, delta) {
  const prop = kind === "entering" ? "doorInCount" : "doorOutCount";
  const cls = kind === "entering" ? "is-entering" : "is-exiting";
  stage[prop] = Math.max(0, stage[prop] + delta);
  stage.officeDoor.classList.toggle(cls, stage[prop] > 0);
}

function cancelOfficeWalkers(stage) {
  for (const cancel of [...stage.officeWalkersActive]) cancel();
  stage.officeWalkersActive.clear();
  stage.officeWalkers.replaceChildren();
  stage.doorInCount = 0;
  stage.doorOutCount = 0;
  stage.officeDoor.classList.remove("is-entering", "is-exiting");
}

function startOfficeWalk(stage, cancelFn) {
  stage.officeWalkersActive.add(cancelFn);
  return () => stage.officeWalkersActive.delete(cancelFn);
}

function walkSubagentIn(stage, entry) {
  entry.cancelOfficeWalk?.();
  entry.officeNode.classList.add("is-arriving");
  let active = true;
  let walker = null;
  let doorActive = false;
  const finish = () => {
    if (!active) return;
    active = false;
    release();
    if (entry.cancelOfficeWalk === finish) entry.cancelOfficeWalk = null;
    if (doorActive) adjustDoorCount(stage, "entering", -1);
    if (walker) pendingAnimations.get(walker)?.stop();
    walker?.remove();
    entry.officeNode.classList.remove("is-arriving");
  };
  const release = startOfficeWalk(stage, finish);
  entry.cancelOfficeWalk = finish;

  requestAnimationFrame(() => {
    if (!active || !stage.item.isConnected || !canAnimateOffice()) {
      finish();
      return;
    }
    const doorPt = officePoint(stage.officeRoom, stage.officeDoorScene);
    const deskPt = officePoint(stage.officeRoom, entry.officeScene);
    if (!doorPt || !deskPt) {
      finish();
      return;
    }
    walker = createWalkerSprite("var(--busy)");
    setWalkerMove(walker, doorPt, deskPt, 0, 1);
    stage.officeWalkers.append(walker);
    doorActive = true;
    adjustDoorCount(stage, "entering", 1);
    playOnce(walker, "is-walking-in", finish, walker, finish);
  });
}

function walkSubagentDelivery(stage, entry) {
  entry.cancelOfficeWalk?.();
  entry.officeExiting = true;
  entry.officeNode.classList.add("is-returning");
  entry.returnTag.hidden = false;
  let active = true;
  let walker = null;
  let doorActive = false;
  const finish = (completed = false) => {
    if (!active) return;
    active = false;
    release();
    if (entry.cancelOfficeWalk === cancel) entry.cancelOfficeWalk = null;
    if (doorActive) adjustDoorCount(stage, "exiting", -1);
    if (walker) pendingAnimations.get(walker)?.stop();
    walker?.remove();
    entry.officeExiting = false;
    entry.officeNode.classList.remove("is-returning");
    entry.returnTag.hidden = true;
    const subs = state.agents.get(stage.sessionId)?.subagents || [];
    collapseDone(stage, subs);
    fadeLater(entry, completed ? FADE_AFTER_MS : 0);
  };
  const cancel = () => finish(false);
  const release = startOfficeWalk(stage, cancel);
  entry.cancelOfficeWalk = cancel;

  requestAnimationFrame(() => {
    if (!active || !stage.item.isConnected || !canAnimateOffice()) {
      finish(false);
      return;
    }
    const deskPt = officePoint(stage.officeRoom, entry.officeScene);
    const mainPt = officePoint(stage.officeRoom, stage.officeMainScene, 0.92);
    const doorPt = officePoint(stage.officeRoom, stage.officeDoorScene);
    if (!deskPt || !mainPt || !doorPt) {
      finish(false);
      return;
    }
    walker = createWalkerSprite("var(--done)", true);
    setWalkerMove(walker, deskPt, mainPt, 1, 1);
    stage.officeWalkers.append(walker);
    playOnce(
      walker,
      "is-walking-deliver",
      () => {
        if (!active || !stage.item.isConnected || !canAnimateOffice()) {
          finish(false);
          return;
        }
        playOnce(stage.officeMainRing, "is-receiving");
        walker.classList.remove("is-carrying-paper");
        doorActive = true;
        adjustDoorCount(stage, "exiting", 1);
        setWalkerMove(walker, mainPt, doorPt, 1, 0);
        playOnce(walker, "is-walking-exit", () => finish(true), walker, cancel);
      },
      walker,
      cancel,
    );
  });
}

function exitMainAgent(stage) {
  stage.cancelMainExit?.();
  stage.lingerUntil = Date.now() + ENDED_EXIT_MS;
  clearTimeout(stage.lingerTimer);
  stage.lingerTimer = setTimeout(() => renderAgents(), ENDED_EXIT_MS + 50);
  let active = true;
  let walker = null;
  let doorActive = false;
  const finish = () => {
    if (!active) return;
    active = false;
    release();
    if (stage.cancelMainExit === finish) stage.cancelMainExit = null;
    if (doorActive) adjustDoorCount(stage, "exiting", -1);
    if (walker) pendingAnimations.get(walker)?.stop();
    walker?.remove();
  };
  const release = startOfficeWalk(stage, finish);
  stage.cancelMainExit = finish;

  requestAnimationFrame(() => {
    if (!active || !stage.item.isConnected || !canAnimateOffice()) {
      finish();
      return;
    }
    const mainPt = officePoint(stage.officeRoom, stage.officeMainScene);
    const doorPt = officePoint(stage.officeRoom, stage.officeDoorScene);
    if (!mainPt || !doorPt) {
      finish();
      return;
    }
    walker = createWalkerSprite("var(--rest)");
    setWalkerMove(walker, mainPt, doorPt, 1, 0);
    stage.officeWalkers.append(walker);
    doorActive = true;
    adjustDoorCount(stage, "exiting", 1);
    playOnce(walker, "is-walking-exit", finish, walker, finish);
  });
}

// ---- Stages (one per session) ---------------------------------------------

function createStage(sessionId) {
  const item = el("li", "stage");
  item.dataset.sessionId = sessionId;

  const head = el("header", "stage-head");
  const project = el("h3", "project"); // a heading, so sessions are reachable by heading
  const meta = el("span", "stage-meta");
  const rest = el("span", "rest-state");
  const providerTag = el("span", "provider-tag");
  providerTag.hidden = true;
  const time = el("span", "time");
  meta.append(rest, providerTag, el("span", "session-id", shortId(sessionId)), time);
  const details = el("button", "details-button", "Details");
  details.type = "button";
  details.dataset.sessionId = sessionId;
  details.setAttribute("aria-controls", "timeline");
  head.append(project, meta, details);

  const stageTitle = el("p", "stage-title");
  stageTitle.hidden = true;

  // Why the session needs you, or that something went wrong. Shown only
  // when there is something to act on; the nodes stay free of tool names.
  const notes = el("p", "stage-notes");
  const waitingNote = el("span", "note note-waiting");
  const failureNote = el("button", "note note-failure");
  failureNote.type = "button";
  failureNote.dataset.sessionId = sessionId;
  notes.append(waitingNote, failureNote);

  const turn = createTurnStrip();

  const flow = el("div", "flow");
  const links = svgEl("svg", "links");
  links.setAttribute("aria-hidden", "true"); // decorative: the nodes carry the text
  const main = el("div", "node node-main");
  const mainActivity = el("span", "node-activity");
  const mainModel = el("span", "node-model");
  mainModel.hidden = true;
  const mainBody = el("div", "node-body");
  mainBody.append(el("span", "node-kind", "Main"), mainActivity, mainModel);
  const mainBubble = createBubble();
  main.append(createFace(), mainBody, mainBubble.bubble);
  const subList = el("ul", "subagent-nodes");
  subList.setAttribute("aria-label", "Subagents");
  const doneChip = el("li", "done-chip");
  doneChip.hidden = true;
  subList.append(doneChip);
  flow.append(links, main, subList);

  const officeRoom = el("div", "office-room solo");
  const officeMain = el("div", "desk-unit is-main");
  const officeMainRing = el("span", "desk-ring");
  officeMainRing.setAttribute("aria-hidden", "true");
  const officeMainBubble = createBubble();
  const officeMainScene = createDeskScene({ hasLamp: true });
  const officeMainActivity = el("span", "desk-activity");
  const officeMainModel = el("span", "node-model");
  officeMainModel.hidden = true;
  const officeMainFailBadge = el("span", "node-fail");
  officeMainFailBadge.hidden = true;
  const officeMainInfo = el("div", "desk-info");
  officeMainInfo.append(
    el("span", "desk-kind", "Main"),
    officeMainActivity,
    officeMainModel,
    officeMainFailBadge,
  );
  officeMain.append(officeMainRing, officeMainBubble.bubble, officeMainScene, officeMainInfo);
  const officeSubFloor = el("ul", "sub-floor");
  officeSubFloor.setAttribute("aria-label", "Subagents");
  const officeDoneChip = el("li", "done-chip");
  officeDoneChip.hidden = true;
  officeSubFloor.append(officeDoneChip);
  const officeDoor = createDoorBay();
  const officeDoorScene = officeDoor.querySelector(".door-svg");
  const officeWalkers = el("div", "office-walkers");
  officeWalkers.setAttribute("aria-hidden", "true");
  officeRoom.append(officeMain, officeSubFloor, officeDoor, officeWalkers);

  item.append(head, stageTitle, notes, turn.strip, flow, officeRoom);
  const stage = {
    sessionId,
    item,
    project,
    rest,
    providerTag,
    time,
    details,
    stageTitle,
    flow,
    links,
    main,
    mainActivity,
    mainModel,
    mainBubble,
    officeRoom,
    officeMain,
    officeMainRing,
    officeMainScene,
    officeMainActivity,
    officeMainModel,
    officeMainFailBadge,
    officeMainBubble,
    officeSubFloor,
    officeDoneChip,
    officeDoor,
    officeDoorScene,
    officeWalkers,
    officeWalkersActive: new Set(),
    cancelMainExit: null,
    doorInCount: 0,
    doorOutCount: 0,
    turn,
    subList,
    doneChip,
    subs: new Map(), // agent_id -> subagent node refs (see createSubNode)
    notes,
    waitingNote,
    failureNote,
    activity: null, // last activity shown, to announce changes
    failedSteps: 0, // last failure count shown, to announce new ones
    lingerUntil: 0, // a finished turn stays on its stage until then (ms)
    lingerTimer: null,
  };
  stageByFlow.set(flow, stage);
  resizeObserver.observe(flow);
  return stage;
}

function createSubNode(stage, animate) {
  const node = el("li", "node node-sub");
  const type = el("span", "node-kind");
  const activity = el("span", "node-activity");
  const model = el("span", "node-model");
  model.hidden = true;
  const failBadge = el("span", "node-fail");
  failBadge.hidden = true;
  const body = el("div", "node-body");
  body.append(type, activity, model);
  const bubble = createBubble();
  node.append(createFace(), body, bubble.bubble, failBadge);
  stage.subList.insertBefore(node, stage.doneChip);

  const officeNode = el("li", "desk-unit is-sub");
  const officeBubble = createBubble();
  const returnTag = el("span", "return-tag", "delivering");
  returnTag.hidden = true;
  const officeScene = createDeskScene({ hasLamp: false });
  const officeType = el("span", "desk-kind");
  const officeActivity = el("span", "desk-activity");
  const officeModel = el("span", "node-model");
  officeModel.hidden = true;
  const officeFailBadge = el("span", "node-fail");
  officeFailBadge.hidden = true;
  const officeInfo = el("div", "desk-info");
  officeInfo.append(officeType, officeActivity, officeModel, officeFailBadge);
  officeNode.append(officeBubble.bubble, returnTag, officeScene, officeInfo);
  stage.officeSubFloor.insertBefore(officeNode, stage.officeDoneChip);

  // One flow per subagent: a faint track, the streaming dashes on top,
  // packets travelling to the subagent, and one packet for the way back.
  const group = svgEl("g", "link");
  const track = svgEl("path", "link-track");
  const flow = svgEl("path", "link-flow");
  group.append(track, flow);
  const packets = [];
  let backPacket = null;
  if (PACKETS) {
    for (let i = 0; i < PACKETS_PER_FLOW; i++) {
      const packet = svgEl("circle", "packet");
      packet.setAttribute("r", "3.5");
      // Spread the packets evenly along the flow.
      packet.style.animationDelay = `${(-i * 1.8) / PACKETS_PER_FLOW}s`;
      packets.push(packet);
    }
    backPacket = svgEl("circle", "packet-back");
    backPacket.setAttribute("r", "4");
    group.append(...packets, backPacket);
  }
  stage.links.append(group);

  return {
    node,
    type,
    activity,
    model,
    failBadge,
    bubble,
    officeNode,
    officeScene,
    returnTag,
    officeType,
    officeActivity,
    officeModel,
    officeFailBadge,
    officeBubble,
    officeExiting: false,
    cancelOfficeWalk: null,
    failedSteps: 0,
    group,
    track,
    flow,
    packets,
    backPacket,
    status: null,
    drawIn: animate && state.view === "flow" && !reducedMotion.matches,
    fadeTimer: null,
  };
}

const pendingAnimations = new WeakMap(); // element -> { stop, className } still playing

/**
 * Run a one-shot CSS animation by adding a class, and clean up after it.
 *
 * `animated` is the element the keyframes actually run on, when the class
 * goes on a parent (a new flow's class is on the group, its draw-in runs on
 * the track). Animation events bubble, so only that element's count: the
 * face's endless blinks never end anything.
 *
 * One one-shot animation per element at a time: a new one replaces the one
 * still playing, so handlers don't pile up and an old class can't restart
 * its animation later. A cancelled animation (its element was hidden, or
 * motion was reduced mid-way) cleans up too, without running `then`.
 */
function playOnce(element, className, then, animated = element, onAbort = null) {
  pendingAnimations.get(element)?.stop();
  void element.getBoundingClientRect(); // restart it if it was already playing
  const stop = () => {
    animated.removeEventListener("animationend", onEnd);
    animated.removeEventListener("animationcancel", onCancel);
    pendingAnimations.delete(element);
    element.classList.remove(className);
  };
  const onEnd = (e) => {
    if (e.target !== animated) return;
    stop();
    then?.();
  };
  const onCancel = (e) => {
    if (e.target !== animated) return;
    stop();
    onAbort?.();
  };
  pendingAnimations.set(element, { stop, className });
  animated.addEventListener("animationend", onEnd);
  animated.addEventListener("animationcancel", onCancel);
  element.classList.add(className);
}

/** Result delivered: a packet travels back along the flow to the main agent. */
function handBack(stage, entry) {
  if (reducedMotion.matches) return; // the colour change says it already
  const arrive = () => playOnce(stage.main, "is-receiving");
  if (entry.backPacket) playOnce(entry.backPacket, "is-travelling", arrive);
  else arrive();
}

function fadeLater(entry, delay) {
  clearTimeout(entry.fadeTimer);
  const fade = () => {
    entry.node.classList.add("is-faded");
    entry.group.classList.add("is-faded");
    entry.officeNode.classList.add("is-faded");
  };
  if (delay > 0) entry.fadeTimer = setTimeout(fade, delay);
  else fade();
}

function updateSubNode(stage, entry, sub, animate) {
  if (entry.status === null && sub.status === "running" && animate && canAnimateOffice()) {
    walkSubagentIn(stage, entry);
  }
  if (sub.status === "done" && entry.status !== "done") {
    const seenRunning = entry.status === "running";
    if (animate && seenRunning && state.view === "flow") handBack(stage, entry);
    if (animate && seenRunning && canAnimateOffice()) walkSubagentDelivery(stage, entry);
    else fadeLater(entry, animate && seenRunning ? FADE_AFTER_MS : 0);
  }

  const subType = sub.agent_type || shortId(sub.agent_id);
  // A finished subagent has handed its result back: say "Done", not "Ended".
  const subAct = sub.status === "done" ? "Done" : activityLabel(sub.activity);
  const subBadge = formatModelBadge(sub.provider, sub.model);

  entry.type.textContent = subType;
  entry.activity.textContent = subAct;
  entry.model.textContent = subBadge;
  entry.model.title = subBadge;
  entry.model.hidden = !subBadge;

  entry.officeType.textContent = subType;
  entry.officeActivity.textContent = subAct;
  entry.officeModel.textContent = subBadge;
  entry.officeModel.title = subBadge;
  entry.officeModel.hidden = !subBadge;

  for (const target of [entry.node, entry.group, entry.officeNode]) {
    target.dataset.activity = sub.activity;
    target.dataset.state = sub.status;
  }
  entry.status = sub.status;
  const subDetail = sub.status === "done" ? null : sub.detail;
  updateBubble(entry.bubble, subDetail, sub.activity, animate && state.view === "flow");
  updateBubble(entry.officeBubble, subDetail, sub.activity, animate && state.view === "office");
  if (animate && sub.failed_steps > entry.failedSteps) {
    flinch(state.view === "office" ? entry.officeNode : entry.node);
  }
  entry.failedSteps = sub.failed_steps;
  // The failure stays on the node that failed, in words.
  const failedText = `${sub.failed_steps} failed`;
  for (const badgeEl of [entry.failBadge, entry.officeFailBadge]) {
    badgeEl.hidden = sub.failed_steps === 0;
    badgeEl.textContent = failedText;
  }
  entry.node.classList.toggle("has-failed", sub.failed_steps > 0);
  entry.officeNode.classList.toggle("has-failed", sub.failed_steps > 0);
}

/** Keep the newest finished subagents visible; fold older ones into a chip. */
function collapseDone(stage, subagents) {
  const done = subagents
    .filter((sub) => sub.status === "done")
    .sort((a, b) => new Date(a.last_event_at) - new Date(b.last_event_at));
  const extra = Math.max(0, done.length - MAX_DONE_VISIBLE);
  const hidden = new Set(
    done
      .slice(0, extra)
      .map((sub) => sub.agent_id)
      .filter((id) => !stage.subs.get(id)?.officeExiting),
  );
  for (const [agentId, entry] of stage.subs) {
    const isHidden = hidden.has(agentId);
    entry.node.hidden = isHidden;
    entry.officeNode.hidden = isHidden;
    entry.group.classList.toggle("is-collapsed", isHidden);
  }
  for (const chip of [stage.doneChip, stage.officeDoneChip]) {
    chip.hidden = hidden.size === 0;
    chip.textContent = `+${hidden.size} done`;
  }
}

// Changes worth announcing when seen live: the moments the user is needed.
const ANNOUNCEMENTS = {
  waiting_input: (project) => `${project} is waiting for you`,
  finished: (project) => `${project} finished its turn`,
};

/** "coder: Edit failed · 10:39" (+ how many this turn when more than one). */
function failureText(agent) {
  const what = `${agent.last_failure_tool || "A step"} failed`;
  const who = agent.last_failure_agent ? `${agent.last_failure_agent}: ` : "";
  const more = agent.failed_steps > 1 ? ` (${agent.failed_steps} this turn)` : "";
  return `${who}${what} · ${clockTime(agent.last_failure_at)}${more}`;
}

function updateNotes(stage, agent) {
  const reason =
    agent.activity === "waiting_input"
      ? oneLine(agent.waiting_reason || "Needs your permission", 120)
      : "";
  stage.waitingNote.textContent = reason;
  stage.waitingNote.hidden = !reason;

  const failed = agent.failed_steps;
  stage.failureNote.textContent = failed ? failureText(agent) : "";
  stage.failureNote.setAttribute(
    "aria-label",
    failed ? `${failureText(agent)}. Show it in the timeline` : "",
  );
  stage.failureNote.hidden = !failed;
  stage.notes.hidden = !reason && !failed;
}

/** A step failed: its node flinches once (the badge or note says it in words). */
function flinch(node) {
  if (!reducedMotion.matches) playOnce(node, "is-flinching");
}

/** The turn just finished, seen live: hold the stage a moment and celebrate. */
function celebrate(stage) {
  stage.lingerUntil = Date.now() + LINGER_MS;
  clearTimeout(stage.lingerTimer);
  stage.lingerTimer = setTimeout(() => renderAgents(), LINGER_MS + 50);
  if (!reducedMotion.matches) {
    if (state.view === "flow") playOnce(stage.main, "is-celebrating");
    else if (!document.hidden) playOnce(stage.officeMainRing, "is-celebrating");
    playOnce(stage.turn.clockValue, "is-celebrating");
  }
}

/** Live changes worth a moment (and a sound, if enabled). */
function playMoments(stage, agent) {
  const was = stage.activity;
  if (agent.activity !== was) {
    if (agent.activity === "finished" && was !== null) {
      celebrate(stage);
      playCue("finished");
    } else if (
      agent.activity === "ended" &&
      was !== null &&
      !stage.item.classList.contains("rest-row") &&
      canAnimateOffice()
    ) {
      exitMainAgent(stage);
    } else if (agent.activity === "waiting_input") {
      playCue("waiting");
    }
  }
  if (agent.failed_steps > stage.failedSteps) {
    playCue("failure");
    // A subagent's failure flinches the subagent (see updateSubNode); the
    // main agent flinches only when none of them failed.
    const subFailed = agent.subagents.some(
      (sub) => sub.failed_steps > (stage.subs.get(sub.agent_id)?.failedSteps ?? 0),
    );
    if (!subFailed) flinch(state.view === "office" ? stage.officeMain : stage.main);
  }
}

function updateStage(stage, agent, liveChange) {
  // A stage seen for the first time paints its state directly, even from
  // the stream (an event can beat the first /agents load): its failures,
  // counters and bubble are not news, so nothing animates or sounds.
  const animate = liveChange && stage.activity !== null;
  const selected = agent.session_id === state.selected;
  const project = projectName(agent.cwd);
  if (animate && agent.activity !== stage.activity && ANNOUNCEMENTS[agent.activity]) {
    announce(ANNOUNCEMENTS[agent.activity](project));
  }
  if (agent.activity !== stage.activity) {
    stage.lingerUntil = 0; // state changed: clear any previous linger/exit walk
    clearTimeout(stage.lingerTimer);
    stage.cancelMainExit?.();
  }
  if (animate) playMoments(stage, agent);
  stage.activity = agent.activity;
  if (animate && agent.failed_steps > stage.failedSteps) {
    announce(`${project}: ${failureText(agent)}`);
  }
  stage.failedSteps = agent.failed_steps;
  updateNotes(stage, agent);
  stage.item.title = [agent.cwd, agent.title].filter(Boolean).join(" — ");
  stage.item.dataset.activity = agent.activity;
  stage.rest.textContent = restState(agent);
  const badge = formatModelBadge(agent.provider, agent.model);
  stage.providerTag.textContent = badge;
  stage.providerTag.title = badge;
  stage.providerTag.hidden = !badge;
  const threadTitle = agent.title ? oneLine(agent.title, 100) : "";
  stage.stageTitle.textContent = threadTitle;
  stage.stageTitle.title = agent.title || "";
  stage.stageTitle.hidden = !threadTitle;
  stage.item.classList.toggle("is-ended", agent.activity === "ended");
  stage.item.classList.toggle("is-waiting", agent.activity === "waiting_input");
  stage.item.classList.toggle("is-selected", selected);
  stage.project.textContent = project;
  stage.time.dataset.time = agent.last_event_at;
  stage.time.textContent = relativeTime(agent.last_event_at);
  stage.details.setAttribute("aria-expanded", String(selected));
  stage.details.setAttribute("aria-label", `Details for ${project}`);

  stage.main.dataset.activity = agent.activity;
  const mainLabel = activityLabel(agent.activity);
  stage.mainActivity.textContent = mainLabel;
  stage.mainModel.textContent = badge;
  stage.mainModel.title = badge;
  stage.mainModel.hidden = !badge;
  updateBubble(stage.mainBubble, agent.detail, agent.activity, animate && state.view === "flow");

  stage.officeMain.dataset.activity = agent.activity;
  stage.officeMainActivity.textContent = mainLabel;
  stage.officeMainModel.textContent = badge;
  stage.officeMainModel.title = badge;
  stage.officeMainModel.hidden = !badge;
  const mainFailedSteps = agent.main_failed_steps ?? 0;
  stage.officeMainFailBadge.hidden = mainFailedSteps === 0;
  stage.officeMainFailBadge.textContent = `${mainFailedSteps} failed`;
  stage.officeMain.classList.toggle("has-failed", mainFailedSteps > 0);
  updateBubble(
    stage.officeMainBubble,
    agent.detail,
    agent.activity,
    animate && state.view === "office",
  );
  updateTurnStrip(stage.turn, agent.turn, animate);

  for (const sub of agent.subagents) {
    let entry = stage.subs.get(sub.agent_id);
    if (!entry) {
      entry = createSubNode(stage, animate);
      stage.subs.set(sub.agent_id, entry);
    }
    updateSubNode(stage, entry, sub, animate);
  }
  collapseDone(stage, agent.subagents);
  stage.flow.classList.toggle("has-subagents", agent.subagents.length > 0);
  stage.officeRoom.classList.toggle("solo", agent.subagents.length === 0);
}

/** Stop everything a stage left running before it is dropped. */
function disposeStage(stage) {
  clearTimeout(stage.lingerTimer);
  cancelOfficeWalkers(stage);
  for (const entry of stage.subs.values()) clearTimeout(entry.fadeTimer);
  resizeObserver.unobserve(stage.flow);
}

/** Point the connectors at where the nodes are now. */
function drawLinks(stage) {
  if (state.view !== "flow") return;
  const box = stage.flow.getBoundingClientRect();
  if (box.width === 0) return; // not laid out yet; the ResizeObserver will call back
  stage.links.setAttribute("viewBox", `0 0 ${box.width} ${box.height}`);

  const main = stage.main.getBoundingClientRect();
  const from = { x: main.right - box.left, y: main.top + main.height / 2 - box.top };
  for (const entry of stage.subs.values()) {
    if (entry.node.hidden) continue;
    const node = entry.node.getBoundingClientRect();
    const to = { x: node.left - box.left, y: node.top + node.height / 2 - box.top };
    const path = connectorPath(from, to);
    entry.track.setAttribute("d", path);
    entry.flow.setAttribute("d", path);
    // Packets follow the same curve (CSS offset-path takes the path data).
    for (const packet of entry.packets) packet.style.offsetPath = `path("${path}")`;
    if (entry.backPacket) {
      entry.backPacket.style.offsetPath = `path("${connectorPath(to, from)}")`;
    }
    entry.group.style.setProperty("--len", `${entry.track.getTotalLength()}px`);
    if (entry.drawIn) {
      entry.drawIn = false; // only now: the draw-in animation needs the path length
      playOnce(entry.group, "is-new", null, entry.track); // draw runs on the track
    }
  }
}

// Redraw a stage's connectors when its size changes (window resize, the
// timeline opening, text wrapping...).
const stageByFlow = new WeakMap(); // .flow element -> stage
const resizeObserver = new ResizeObserver((entries) => {
  for (const { target } of entries) {
    const stage = stageByFlow.get(target);
    if (stage) drawLinks(stage);
  }
});

/** Put `items` in `list` in this order, moving nodes only when it changed. */
function syncList(list, items, onBeforeReorder = null) {
  // Moving a node restarts its CSS animations, so leave a list alone when
  // its order is already right.
  const current = list.children;
  if (items.length !== current.length || items.some((item, i) => item !== current[i])) {
    onBeforeReorder?.();
    list.replaceChildren(...items);
  }
}

/** Sync every session with state.agents. `animate`: the change was seen live. */
function renderAgents(animate = false) {
  const agents = [...state.agents.values()].sort(byStageOrder);
  // Sessions the server stopped listing (silent too long): forget their nodes.
  for (const [sessionId, stage] of state.stages) {
    if (!state.agents.has(sessionId)) {
      disposeStage(stage);
      state.stages.delete(sessionId);
    }
  }
  for (const agent of agents) {
    if (!state.stages.has(agent.session_id)) {
      state.stages.set(agent.session_id, createStage(agent.session_id));
    }
  }

  // Update before inserting: a new element then enters the page already in
  // its activity colours, instead of transitioning from the default grey.
  for (const agent of agents) {
    updateStage(state.stages.get(agent.session_id), agent, animate);
  }

  const live = [];
  const resting = [];
  for (const agent of agents) {
    const stage = state.stages.get(agent.session_id);
    const atRest = isAtRest(agent);
    if (atRest && stage.officeWalkersActive.size > 0) {
      cancelOfficeWalkers(stage);
      collapseDone(stage, agent.subagents);
    }
    stage.item.classList.toggle("stage", !atRest);
    stage.item.classList.toggle("rest-row", atRest);
    (atRest ? resting : live).push(stage.item);
  }
  syncList(dom.agentList, live, () => {
    for (const item of live) {
      const stage = state.stages.get(item.dataset.sessionId);
      if (stage?.officeWalkersActive.size) {
        cancelOfficeWalkers(stage);
        collapseDone(stage, state.agents.get(stage.sessionId)?.subagents || []);
      }
    }
  });
  syncList(dom.restList, resting);

  dom.empty.hidden = agents.length > 0;
  dom.liveEmpty.hidden = live.length > 0 || agents.length === 0;
  dom.restSection.hidden = resting.length === 0;
  dom.restCount.textContent = resting.length;
  document.title = pageTitle(agents);
  renderSummary(agents);

  // Flows last: they measure the nodes, so the page must be final.
  for (const agent of agents) {
    if (!isAtRest(agent)) drawLinks(state.stages.get(agent.session_id));
  }
}

// ---- "At rest": folded by default ------------------------------------------

// Past sessions pile up, so the list stays folded unless you open it. The
// choice is a per-browser convenience; storage may be unavailable.
const REST_OPEN_KEY = "agent-monitor:rest-open";

function setRestOpen(open, remember = false) {
  dom.restList.hidden = !open;
  dom.restToggle.setAttribute("aria-expanded", String(open));
  if (!remember) return;
  try {
    localStorage.setItem(REST_OPEN_KEY, open ? "1" : "0");
  } catch {
    // private mode or blocked storage: it just won't be remembered
  }
}

function restOpenAtStart() {
  try {
    return localStorage.getItem(REST_OPEN_KEY) === "1";
  } catch {
    return false;
  }
}

setRestOpen(restOpenAtStart());
dom.restToggle.addEventListener("click", () => setRestOpen(dom.restList.hidden, true));

// ---- Summary and keyboard navigation ---------------------------------------

/** Create the summary chips once; renderSummary only updates them. */
function createSummary() {
  const chips = new Map();
  for (const { kind, key } of SUMMARY) {
    const chip = el("button", "chip");
    chip.type = "button";
    chip.dataset.kind = kind;
    if (key) chip.setAttribute("aria-keyshortcuts", key);
    chip.hidden = true;
    chips.set(kind, chip);
  }
  dom.summary.append(...chips.values());
  return chips;
}

const summaryChips = createSummary();

function renderSummary(agents) {
  for (const { kind, label, matches } of SUMMARY) {
    const count = agents.filter(matches).length;
    const chip = summaryChips.get(kind);
    chip.hidden = count === 0;
    chip.textContent = `${count} ${label}`;
    chip.setAttribute("aria-label", `${count} ${label}: go to the next one`);
  }
}

/** Sessions in the order they appear on the page (live, then at rest). */
function sessionsInPageOrder() {
  return [...document.querySelectorAll("#agent-list > li, #rest-list > li")]
    .map((item) => state.agents.get(item.dataset.sessionId))
    .filter(Boolean);
}

/** Bring a session into view and put keyboard focus on it. */
function focusSession(sessionId) {
  const stage = state.stages.get(sessionId);
  if (!stage) return;
  if (dom.restList.contains(stage.item)) setRestOpen(true);
  const behavior = reducedMotion.matches ? "auto" : "smooth";
  stage.item.scrollIntoView({ block: "center", behavior });
  stage.details.focus({ preventScroll: true });
  stage.item.classList.add("is-target");
  setTimeout(() => stage.item.classList.remove("is-target"), TARGET_HIGHLIGHT_MS);
}

/** Go to the next session a summary chip counts, cycling through them. */
function jumpTo(kind) {
  const { matches } = SUMMARY.find((entry) => entry.kind === kind);
  const targets = sessionsInPageOrder().filter(matches);
  if (!targets.length) return;
  const next = ((state.jumps[kind] ?? -1) + 1) % targets.length;
  state.jumps[kind] = next;
  focusSession(targets[next].session_id);
}

/** Move focus to the next (+1) or previous (-1) session on the page. */
function moveFocus(step) {
  const sessions = sessionsInPageOrder();
  if (!sessions.length) return;
  const current = document.activeElement?.closest?.("[data-session-id]")?.dataset.sessionId;
  const index = sessions.findIndex((agent) => agent.session_id === current);
  const next = index === -1 ? 0 : (index + step + sessions.length) % sessions.length;
  focusSession(sessions[next].session_id);
}

const SHORTCUTS = {
  w: () => jumpTo("waiting"),
  f: () => jumpTo("failed"),
  j: () => moveFocus(1),
  k: () => moveFocus(-1),
};

function onShortcut(e) {
  if (e.ctrlKey || e.metaKey || e.altKey || e.repeat) return;
  if (e.target.closest?.("input, textarea, select, [contenteditable]")) return;
  if (dom.timeline.matches(":modal")) return; // the sheet owns the keyboard
  const action = SHORTCUTS[e.key];
  if (!action) return;
  e.preventDefault();
  action();
}

// ---- Timeline (behind each stage's "Details" button) ----------------------

function renderEvent(event) {
  const fromSubagent = Boolean(event.agent_id);
  const item = el("li", `event kind-${eventKind(event.hook_event_name)}`);
  if (fromSubagent) item.classList.add("from-subagent");

  const title = el("div", "event-title");
  title.append(el("span", null, eventLabel(event)));
  if (event.tool_name) title.append(el("span", "tool", event.tool_name));
  if (fromSubagent) {
    title.append(el("span", "agent-tag", event.payload?.agent_type || shortId(event.agent_id)));
  }
  // The raw hook name stays, small, for debugging.
  title.append(el("span", "hook-name", event.hook_event_name));

  item.append(el("time", "event-time", clockTime(event.received_at)), title);
  const detail = eventDetail(event);
  if (detail) item.append(el("div", "event-detail", detail));
  return item;
}

function renderTimeline() {
  const agent = state.agents.get(state.selected);
  // The heading stays "Timeline"; the subject sits below it in normal case,
  // so the session id reads exactly as it does on the stage.
  const badge = agent ? formatModelBadge(agent.provider, agent.model) : "";
  const title = agent?.title ? oneLine(agent.title, 60) : "";
  dom.timelineSubject.textContent = agent
    ? [projectName(agent.cwd), title, badge, shortId(agent.session_id)]
        .filter(Boolean)
        .join(" · ")
    : "";
  // Newest first, so live events appear at the top.
  dom.eventList.replaceChildren(...state.events.toReversed().map(renderEvent));
  if (state.focusFailure && state.events.length) showLatestFailure();
}

/** Scroll the timeline to its newest failed step and focus it. */
function showLatestFailure() {
  state.focusFailure = false;
  const row = dom.eventList.querySelector(".kind-error"); // newest first
  if (!row) return;
  row.tabIndex = -1;
  row.classList.add("is-target");
  row.scrollIntoView({ block: "center" });
  row.focus({ preventScroll: true });
}

function updateRelativeTimes() {
  for (const node of document.querySelectorAll(".layout [data-time]")) {
    node.textContent = relativeTime(node.dataset.time);
  }
}

function setConnection(status, label) {
  dom.connection.dataset.state = status;
  dom.connection.textContent = label;
}

// ---- Data -----------------------------------------------------------------

async function fetchJson(url) {
  const response = await fetch(url, { cache: "no-store" });
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
  return response.json();
}

async function refreshAgents() {
  try {
    const agents = await fetchJson("/agents");
    state.agents = new Map(agents.map((agent) => [agent.session_id, agent]));
    renderAgents();
  } catch (error) {
    console.warn("Could not load sessions", error); // keep showing the last state
  }
}

async function loadTimeline(sessionId) {
  try {
    const events = await fetchJson(`/agents/${encodeURIComponent(sessionId)}/events`);
    if (state.selected !== sessionId) return; // the user picked another one meanwhile
    state.events = events;
    renderTimeline();
  } catch (error) {
    console.warn("Could not load timeline", error);
  }
}

/**
 * Open the timeline dialog in the form that suits the screen. showModal()
 * gives the small-screen sheet focus containment, an inert page behind it
 * and Esc for free; show() keeps the overview usable beside the drawer.
 */
function openTimelineDialog() {
  if (wideScreen.matches) dom.timeline.show();
  else dom.timeline.showModal();
  dom.timelineTitle.focus(); // land on what just opened
}

function selectSession(sessionId) {
  state.selected = sessionId;
  state.events = [];
  if (!dom.timeline.open) openTimelineDialog();
  renderAgents();
  renderTimeline();
  loadTimeline(sessionId);
}

function closeTimeline() {
  dom.timeline.close(); // cleanup runs in the "close" listener below
}

/** The dialog closed (button, Esc, or the browser): reset and refocus. */
function onTimelineClosed() {
  if (state.reopening) return;
  const opener = state.stages.get(state.selected)?.details;
  state.selected = null;
  state.events = [];
  renderAgents();
  opener?.focus(); // give keyboard focus back to the button that opened it
}

function handleStreamMessage(message) {
  const { event, agent } = JSON.parse(message.data);
  state.agents.set(agent.session_id, agent);
  renderAgents(true);

  const alreadyShown = state.events.some((e) => e.id === event.id);
  if (event.session_id === state.selected && !alreadyShown) {
    state.events.push(event);
    renderTimeline();
  }
}

function connectStream() {
  const source = new EventSource("/stream");

  source.addEventListener("open", () => {
    setConnection("live", "live");
    // Catch up on anything that happened while we were disconnected.
    refreshAgents();
    if (state.selected) loadTimeline(state.selected);
  });

  source.addEventListener("agent_event", handleStreamMessage);

  source.addEventListener("error", () => {
    setConnection("reconnecting", "reconnecting…");
    // EventSource retries by itself unless the server answered with an
    // error status; in that case it gives up (CLOSED) and we retry.
    if (source.readyState === EventSource.CLOSED) {
      source.close();
      setTimeout(connectStream, RECONNECT_DELAY_MS);
    }
  });
}

// ---- Start ----------------------------------------------------------------

document.querySelector(".layout").addEventListener("click", (e) => {
  const note = e.target.closest(".note-failure");
  if (note) {
    state.focusFailure = true;
    if (note.dataset.sessionId === state.selected) renderTimeline();
    else selectSession(note.dataset.sessionId);
    return;
  }
  const button = e.target.closest(".details-button");
  if (!button) return;
  if (button.dataset.sessionId === state.selected) closeTimeline();
  else selectSession(button.dataset.sessionId);
});

dom.closeTimeline.addEventListener("click", closeTimeline);

dom.summary.addEventListener("click", (e) => {
  const chip = e.target.closest(".chip");
  if (chip) jumpTo(chip.dataset.kind);
});

document.addEventListener("keydown", onShortcut);

// A modal dialog closes on Esc by itself; the drawer (non-modal) does not.
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && dom.timeline.open) closeTimeline();
});

dom.timeline.addEventListener("close", onTimelineClosed);

// Crossing the breakpoint with the timeline open: reopen it in the other form.
wideScreen.addEventListener("change", () => {
  if (!dom.timeline.open) return;
  state.reopening = true;
  dom.timeline.close();
  state.reopening = false;
  openTimelineDialog();
});

dom.soundToggle.addEventListener("click", () => {
  const enabled = !sound.enabled;
  setSound(enabled);
  writeSoundPreference(enabled);
  if (enabled) {
    // This click is the gesture that unlocks audio; then preview "on".
    unlockAudio().then(() => {
      sound.lastAt = -Infinity;
      playCue("finished");
    });
  }
});

dom.viewSwitch.addEventListener("click", (e) => {
  const button = e.target.closest(".view-btn");
  if (!button) return;
  setView(button.dataset.view, true);
});

// Keep the wide-screen drawer aligned below the top bar even if chips wrap.
const topbar = document.querySelector(".topbar");
if (topbar) {
  const syncTopbarHeight = () => {
    const height = Math.ceil(topbar.getBoundingClientRect().height);
    if (height > 0) document.documentElement.style.setProperty("--topbar-height", `${height}px`);
  };
  new ResizeObserver(syncTopbarHeight).observe(topbar);
  syncTopbarHeight();
}

// Remembered view and sound settings (sound still unlocks on first gesture).
setView(readViewPreference());
setSound(readSoundPreference());
syncVisibilityPause();
document.addEventListener("visibilitychange", syncVisibilityPause);
reducedMotion.addEventListener("change", () => {
  if (reducedMotion.matches) stopAllOfficeWalkers();
});
for (const type of ["pointerdown", "keydown"]) {
  document.addEventListener(type, () => sound.enabled && unlockAudio(), { once: true });
}

connectStream();
setInterval(refreshAgents, REFRESH_INTERVAL_MS);
setInterval(updateRelativeTimes, CLOCK_INTERVAL_MS);
setInterval(tickTurnClocks, 1_000);
