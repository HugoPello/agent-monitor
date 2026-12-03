# Project status

Each phase is one branch and one PR. A phase is done when tests are green,
ruff is clean and the PR is merged.

## Phase 0 — Project setup (`chore/project-setup`)

- [x] `CLAUDE.md` with project rules
- [x] `PROJECT_STATUS.md` (this file)
- [x] `researcher` subagent (`.claude/agents/researcher.md`)
- [x] `pyproject.toml` with ruff and pytest config
- [x] `.gitignore` and `.env.example`
- [x] Package skeleton with a smoke test
- [x] README skeleton (UTF-8)
- [x] GitHub Actions CI: ruff + pytest

## Phase 1 — Event model and storage (`feat/event-model-storage`)

- [x] Pydantic `HookEvent` model (required: `session_id`, `hook_event_name`; extra fields allowed)
- [x] Long strings truncated before storage (10k chars)
- [x] SQLite schema and `EventStore` (stdlib `sqlite3`, WAL, one connection per operation)
- [x] Tests for the model and the store

## Phase 2 — REST API and status (`feat/events-api`)

- [x] Settings from `.env` (pydantic-settings)
- [x] `POST /events`
- [x] `GET /agents` (current state per session, with subagents)
- [x] `GET /agents/{id}/events` (timeline)
- [x] Pure status computation function
- [x] `python -m agent_monitor` entry point
- [x] Config, status, storage and API tests

## Phase 3 — Real-time stream (`feat/sse-stream`)

- [x] In-memory broadcaster (one bounded queue per client, slow clients dropped)
- [x] `GET /stream` (SSE) with retry hint and keep-alive pings
- [x] Each message carries the event and the session's updated summary
- [x] Clean shutdown with open streams (`MonitorServer`)
- [x] Stream tests, including a real-server integration test

## Phase 4 — Hook script (`feat/hook-script`)

- [x] `hooks/send_event.py` (stdlib only, 2 s timeout, always exit 0, ignores proxies)
- [x] `hooks/settings.example.json` (async command hooks, enabled per project)
- [x] Tests: server up/down/unresponsive, invalid input, proxies, logging
- [x] Verify with real events: subagent `session_id` and `agent_id`
  - Subagent events carry the **parent's** `session_id`, plus `agent_id` and `agent_type`.
  - Main-agent events have no `agent_id`.
  - The `Agent` tool can return (`PostToolUse`) before the subagent finishes (background subagents), so subagent state must come from `SubagentStart`/`SubagentStop`, not from the `Agent` tool call.

## Phase 5 — Dashboard (`feat/dashboard`)

- [x] Static page served by FastAPI (`/` and `/static`), shipped as package data
- [x] One card per session, subagents nested, status badge (colour + label)
- [x] Event timeline, live updates via `EventSource`, catch-up on reconnect
- [x] XSS-safe rendering (`textContent` only, guarded by a test)
- [x] CI checks the built wheel contains the dashboard files
- [x] Verified in a browser with real events (dark/light, desktop/mobile)

## Phase 6 — Docs and Docker (`docs/readme-docker`)

- [x] README: demo GIF, mermaid diagram, quick start, hook setup, design decisions
- [x] `scripts/demo.py`: fictional sessions to try the dashboard without Claude Code
- [x] `Dockerfile` (multi-stage, from wheel, non-root, health check) and `.dockerignore`
- [x] CI job that builds the image and smoke-tests the container
- [x] MIT license

**MVP complete.**

## Phase 7 — Activity model (`feat/activity-model`)

- [x] `Activity` (idle, thinking, researching, coding, running, delegating,
      working, waiting for you, stale, ended) derived by a pure function from
      the status and the running tool
- [x] One `TOOL_ACTIVITY` table with tool names from the Claude Code tools
      reference; unknown and MCP tools fall back to "working"
- [x] Per-subagent activity from its own latest event, plus `last_event_at`;
      a running subagent silent past `stale_after` is stale
- [x] `activity` exposed in `/agents` and in every SSE message
      (`current_tool` kept for debugging)
- [x] Tests with exact timestamps for every rule

## Phase 8 — Flow dashboard (`feat/flow-dashboard`)

- [x] One stage per session: main agent on the left, subagents on the right,
      each node showing only its activity (and `agent_type` for subagents)
- [x] Keyed DOM updates instead of rebuilding on every event, stable stage order
- [x] SVG connectors measured from the CSS-grid layout, redrawn on resize
- [x] Colour and soft pulse per activity, in light and dark themes
- [x] Live-only animations: connector draws on start, dashes flow while
      running, a pulse returns to the main agent on stop, then the node fades
- [x] `prefers-reduced-motion`: no movement, colours and labels still change
- [x] Edge cases: "+N done" beyond four finished subagents, stale subagents
      (dashed, no flow), several sessions, reconnect catch-up without replay
- [x] Full timeline behind a per-stage "Details" button
- [x] XSS guard extended (DOMParser, setHTMLUnsafe, inline handlers...)
- [x] Verified in a browser with demo data (desktop/mobile, dark/light)

Design review with the `impeccable` skill (critique: isolated design review
plus detector). First run 23/36; its five priority issues are fixed here:

- [x] "Finished" activity: a turn that ended with `Stop` is no longer "Idle"
- [x] Waiting sessions surface: urgency order, "(1) waiting" tab title,
      tinted stage, polite screen-reader announcements, named Details buttons
- [x] Timeline as a full-screen sheet below 900px; focus moves into it
- [x] Finished nodes keep 4.5:1 text (fade the frame, not the label)
- [x] Plain-language timeline ("You asked", "Tool failed"), raw hook name kept small
- [x] Dashboard files served with `Cache-Control: no-cache` (a cached
      index.html could meet a newer app.js)

Second run (23/36) found three deeper P1s, fixed here too:

- [x] Timeline as a `<dialog>`: modal sheet below 900px (focus contained,
      inert page, 44px close on touch), non-modal side drawer above it that
      pushes the page instead of reflowing the grid to one column
- [x] The stage says why it needs you ("Claude needs your permission to use
      Bash") and when a step failed in this turn (`waiting_reason`,
      `failed_steps`, `last_failure_at` in the summary)
- [x] Ended stages keep 4.5:1 text; new stages paint in their colours on load

Third run: 24/40 (21/36 on the same heuristics). Scores are noisy across
independent reviews; the remaining issues (failure tied to its node,
attention hierarchy, empty cards, palette families) mostly belong to the
shell redesign. Reports live in `.impeccable/critique/` (local, ignored).

## Phase 9 — Shell redesign (`feat/shell-redesign`)

Done with the `impeccable` skill: `PRODUCT.md` from an interview, two
concept-seed hands rejected, then a direction pinned by the owner ("simple,
modern, cybernetic, with marked and moving flows") and approved from one mock.
Contract in `.impeccable/surfaces/`, system documented in `DESIGN.md`.

- [x] A "live circuit": dark reticle ground (light variant too), hairline
      panels, monospace for anything measured, no web fonts
- [x] Colour families with one job each: cyan busy, amber needs you (the only
      pulse), red failures, green delivered, slate at rest
- [x] Live sessions as full stages; quiet ones as compact "At rest" rows
- [x] Flows: streaming dashes and packets of light to running subagents
      (CSS offset-path), a green packet back when one finishes
- [x] Attention summary chips that jump to sessions; keys w, f, j/k, Esc
- [x] Failures on the node that failed ("1 failed"), a note naming agent and
      tool that opens the timeline at that row (`failed_steps`,
      `last_failure_tool`, `last_failure_agent` in the API)
- [x] Project names as headings; detector clean against `DESIGN.md`
- [x] Verified in a browser: dark/light, desktop/mobile, live hand-back,
      shortcuts, failure jump

## Phase 10 — Demo and docs (`docs/flow-demo`)

- [x] `scripts/demo.py` replays three sessions in about 40 s: three
      subagents in parallel, one failing a test run and retrying, a
      permission prompt, a session already ended (for "At rest")
- [x] `tests/test_demo.py` checks the end state: activities, three finished
      subagents, the failure attributed to the right subagent and tool
- [x] README: features of the live circuit, a "Status and activity" section
      with the tool → activity table, GIF caption, design decision on
      animations showing only what hooks prove
- [x] Demo pacing checked live in a browser
- [x] `docs/demo.gif` re-recorded on the new design by the owner (1200 px, 2 MB)

## Phase 11 — T3 Code multi-provider source (`feat/t3code-source`)

- [x] `source_cursors` table and atomic `add_batch_with_cursor` in `EventStore`
- [x] Read-only T3 Code `statev2.sqlite` reader & pure translator (`src/agent_monitor/t3code.py`) supporting Claude, Gemini/Antigravity, OpenCode, and delegated/native subagents
- [x] Lifespan background polling and live SSE publishing in `api.py`
- [x] Automatic deduplication of Claude Code hooks running inside T3 Code (`X-T3Code-Thread-Id`)
- [x] `provider`, `model`, and `title` metadata on summaries and neutral badges in the dashboard
- [x] Extended `TOOL_ACTIVITY` table (`Command`, `FileChange`, `delegate_task`, `invoke_subagent`)
- [x] Unit and integration tests with synthetic T3 Code SQLite fixtures, plus manual read-only verification against local `statev2.sqlite`

## Phase 12 — Tray launcher (`feat/tray-launcher`)

- [x] `agent-monitor-tray` (`src/agent_monitor/tray.py`): server in a background
      thread, tray icon (the brand mark, drawn with Pillow), the dashboard opens
      on launch and on click (debounced for double-clicks), Quit stops cleanly
- [x] A second launch, or the Docker container on the same port, just opens the
      dashboard; a busy port shows a Windows error box; output goes to
      `data/agent-monitor-tray.log` when there is no console
- [x] Optional `tray` extra (pystray 0.19.5, Pillow 13); Pillow also in `dev`
      for the icon tests
- [x] `scripts/install_shortcut.ps1`: Start Menu and desktop shortcuts running
      the signed `pythonw.exe` (pip's unsigned `.exe` launcher was blocked by
      Windows), started in the repo folder so the same database is used;
      `-NoDesktop`, `-Remove`
- [x] Tested: server start/stop and busy port, "already running" check, log
      redirection, icon and .ico (BMP entries), debounce
- [x] Tried by the owner: tray icon, click to open, Quit

## Fix — Quiet history (`fix/quiet-history`)

- [x] A stale subagent (no end event: cut off, or imported from T3 Code
      without one) no longer counts as running, so days-old sessions leave
      Live; rest rows say how many went stale
- [x] Long subagent names on a rest row collapse to "N subagents done"
- [x] "At rest" folded by default behind its title, with a count; the choice
      is remembered per browser, and jumping to a session unfolds it
- [x] Checked in a browser against a copy of real data (1 live, 10 at rest)

## Fix — Hide Claude Code's internal helpers (`fix/hide-internal-subagents`)

- [x] A "subagent" that only ever sends an untyped `SubagentStop` (no start,
      no tools) is Claude Code's own helper, such as the reply suggester, so it
      is left out of the subagents; its event stays in the timeline
- [x] Narrow rule, inferred from observed events: a type or any other event
      keeps it; tested both ways and checked against real data

## Fix — Session expiry (`fix/session-expiry`)

- [x] Sessions silent past `ENDED_AFTER_SECONDS` (default 2 h) are `ended`, even without
      `SessionEnd` (closed terminals, killed processes, T3 Code threads); their unfinished
      subagents stop counting as running, so they fold into "At rest"
- [x] `GET /agents` hides sessions silent past `HIDE_AFTER_SECONDS` (default 24 h);
      `?all=true` lists them all. Events stay in the database
- [x] Dashboard forgets nodes of sessions the server no longer lists
- [ ] Later: emit `SessionEnd` from the T3 Code reader when a thread is deleted or archived

## Phase 13 — Live details (`feat/live-details`)

- [x] `detail` on sessions and subagents: what the running tool works on (kept when stale)
- [x] `turn` stats on sessions: start, end, files changed, commands, searches, subagents
- [x] Faces: an SVG visor per node whose expression and gaze follow the activity
- [x] Bubbles with the live detail, typed out when it changes live
- [x] Turn strip with a ticking clock and counters; recap on rest rows
- [x] Moments seen live: finished turns linger and celebrate, failed steps flinch
- [x] Optional synthesised sound cues (off by default, remembered per browser)
- [x] Reduced motion keeps expressions without movement; narrow screens drop subagent faces
- [x] Reviewed by Gemini 4 Neon (server and dashboard), findings fixed
- [x] Phase 2: an "office" view with walking avatars, as a second view mode (Phase 14)

## Docs — Multi-agent demo (`docs/demo-multi-agent`)

- [x] `scripts/demo.py` written as one track per session, interleaved by time:
      two live sessions at once (Claude Opus and Gemini via Antigravity) plus
      one ended, paced so each state is held long enough to read
- [x] Covers subagents in parallel, a failure and retry, a permission prompt,
      thinking, research, coding, commands, provider/model badges and "At rest"
- [x] `tests/test_demo.py`: end state of all three sessions, sessions overlap
- [x] `docs/demo.gif` re-recorded from the script at normal speed (960 px,
      ~47 s, 1.1 MB); a first cut with four sessions was too busy

## Phase 14 — Office view (`feat/office-view`)

- [x] Accessible `Flow` | `Office` view switcher (`role="group"`, `aria-pressed`)
      in the top bar, persisted in `localStorage` (`agent-monitor:view`)
- [x] Both views share the top bar, attention chips, sound toggle, live status,
      ARIA announcements, shortcuts (`w`, `f`, `j`/`k`, `Esc`), `At rest`, and
      the `<dialog>` timeline
- [x] Custom pixel-art SVG rooms (`.office-room`) with main desk, auxiliary
      subagent desks, and office door (`shape-rendering="crispEdges"`,
      `createElementNS` only, no external assets)
- [x] Single-SVG `<g>` pose layers switched by CSS `[data-activity]` /
      `[data-state="done"]` for all activities (`researching`, `coding`,
      `running`, `thinking`, `delegating`, `working`, `waiting_input`, `stale`,
      `ended`, `finished`, `idle`) without DOM rebuilds
- [x] Shared detail speech bubble, turn strip, failure flinch, crossed visor
      eyes, `"N failed"` badge (`main_failed_steps` on `AgentSummary`), and
      clickable failure note
- [x] Live-only SSE moments: `SubagentStart` walks in from the door,
      `SubagentStop` walks to the main desk carrying a blank paper sheet
      (triggering a green acknowledgment ring) and exits through the door
      before folding past four done subagents (`+N done`), `Finished` lingers
      5 s celebrating, and `Ended` turns off the lamp and walks out;
      in-flight walkers clean up on reorder, collapse, view switch, and
      animation cancel
- [x] Performance and accessibility: `transform`/`opacity`-only animations,
      infinite animations paused on hidden tab (`visibilitychange`),
      `prefers-reduced-motion` static poses, WCAG AA contrast in dark and
      light themes, dynamic drawer offset (`--topbar-height`), and responsive
      390 px mobile layout with zero horizontal overflow
- [x] Verified locally via headless Chrome CDP captures and read-only reviews
      by Gemini 4 Neon (two intermediate passes) and Claude Opus 5.5 (final
      pass, all findings verified and fixed)
