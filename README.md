# agent-monitor

[![CI](https://github.com/HugoPello/agent-monitor/actions/workflows/ci.yml/badge.svg)](https://github.com/HugoPello/agent-monitor/actions/workflows/ci.yml)
![Python](https://img.shields.io/badge/python-3.12%2B-blue)
[![License: MIT](https://img.shields.io/badge/license-MIT-green)](LICENSE)

**A real-time dashboard for your [Claude Code](https://code.claude.com) and T3 Code agents.**
See every session at a glance: what it is doing right now, which subagents
it delegated to (across Claude, Gemini/Antigravity, OpenCode, and others),
what failed, and when it is waiting for you.

![agent-monitor dashboard: two sessions work at once; one delegates to two subagents, one of them fails a step, the session asks for a permission, then both finish](docs/demo.gif)

*Two sessions work at once, each labelled with its provider and model. One
hands work to two subagents: work streams along each flow while they run, a
failed test run is marked on the subagent that failed, and the session stops
for a permission before it finishes. The other thinks, searches, runs
commands and writes code on its own, then folds into "At rest". The data is
made up, from [`scripts/demo.py`](scripts/demo.py).*

## Features

- **Two views: Flow & Office.** Switch anytime between **Flow** (a live
  circuit with the main agent on the left, subagents on the right, streaming
  flows, and return packets) and **Office** (custom pixel-art SVG rooms where
  each agent sits at a desk with an activity pose, live subagents walk in
  through the door, hand back a blank paper sheet on completion, and exit).
  Your view choice is remembered in the browser.
- **What each agent is doing, in one word:** `Thinking`, `Researching`,
  `Coding`, `Running`, `Delegating`, `Waiting for you`, `Finished`, `Stale`,
  `Ended`. See [Status and activity](#status-and-activity).
- **Only what is active is in view.** *Live* shows the sessions that are
  working or need you. Finished and past sessions fold into one *At rest*
  line with a count; open it to browse the history.
- **Every agent, labelled.** Each node shows its provider and, when known,
  its model (`claude · opus-5-5`, `antigravity · gemini-4-neon`), for
  sessions from Claude Code hooks and from T3 Code alike.
- **Agents you can watch.** Each agent has a small face that follows its
  activity (scanning while it researches, looking at its subagents while it
  delegates, dozing when stale) and a bubble with what it is working on right
  now: `$ pytest -q`, `static/app.js`, the search it runs.
- **The turn at a glance:** a running clock and counters for files changed,
  commands run, searches and subagents. A finished turn stays on screen for
  a moment ("Done in 4m 12s") before folding away; a failed step makes its
  node flinch.
- **Optional sounds** (off by default) when a turn finishes, a session needs
  you, or a step fails.
- **Attention first.** Sessions that need you come first, and only
  `Waiting for you` pulses. Chips in the top bar count what is waiting,
  failed, working and finished; click one to jump to it.
- **Failures where they happened.** A failed step is marked on the node that
  failed ("1 failed") and named in the session ("general-purpose: Bash
  failed"). Clicking it opens the timeline at that row.
- **Event timeline** per session, behind *Details*: the command run, the file
  edited, the prompt, Claude's last reply. A side drawer on wide screens, a
  full-screen sheet on phones.
- **Keyboard shortcuts:** `w` next waiting, `f` next failure, `j`/`k` move
  between sessions, `Esc` close the timeline.
- **Dark and light themes**, a mobile layout, automatic animation pause when
  the browser tab is hidden (`visibilitychange`), and no motion under
  `prefers-reduced-motion`.
- **Live updates** over Server-Sent Events, with automatic catch-up after a
  reconnect.
- **Start it from the tray** on Windows: a shortcut starts the server with
  no terminal and opens the dashboard; the tray icon reopens it or quits.
  See [Run it from the tray](#run-it-from-the-tray-windows).
- **Safe by default:**
  - the hook never slows down or breaks Claude Code;
  - the server listens only on `127.0.0.1`;
  - payloads are rendered as text, never as HTML.
- **Small and dependency-light:** FastAPI + SQLite on the server, plain
  HTML/CSS/JS in the browser, and a hook that uses only the standard library.

## How it works

```mermaid
flowchart LR
    subgraph CC["Claude Code session"]
        H["Hook event<br/>(PreToolUse, Stop, ...)"]
    end
    H -- "JSON on stdin" --> S["hooks/send_event.py<br/>async, 2 s timeout"]
    S -- "POST /events" --> API["FastAPI server"]
    T3[("T3 Code<br/>statev2.sqlite")] -- "read-only poll<br/>every 0.5 s" --> R["T3 Code reader<br/>translates to hook events"]
    R --> API
    API -- "validate + store" --> DB[("SQLite")]
    API -- "publish" --> B["Broadcaster<br/>one queue per client"]
    B -- "SSE: GET /stream" --> UI["Dashboard<br/>HTML + vanilla JS"]
    UI -- "GET /agents<br/>GET /agents/{id}/events" --> API
```

1. **Sources.** Events arrive two ways:
   - **Hook.** Claude Code runs [`hooks/send_event.py`](hooks/send_event.py)
     on each lifecycle event (session start, prompt, tool use, subagent
     start/stop, notification, stop...). The script forwards the event's JSON
     to the server in the background.
   - **T3 Code.** If T3 Code is installed, a background task in the server
     ([`t3code.py`](src/agent_monitor/t3code.py)) reads its database in
     read-only mode and translates new threads and steps into the same event
     format, for every provider T3 Code runs. See
     [Connect T3 Code](#connect-t3-code-automatic).
2. **Store.** The server validates each event with Pydantic and stores it in
   SQLite.
3. **Status.** The server works out each session's current status from its
   event history ([`status.py`](src/agent_monitor/status.py)).
4. **Stream.** The new event and the session's updated summary are pushed to
   every open dashboard over Server-Sent Events.
5. **Dashboard.** The page loads the current state once, then applies live
   updates.

## Quick start

Requires **Python 3.12+**.

```bash
git clone https://github.com/HugoPello/agent-monitor.git
cd agent-monitor
python -m venv .venv
.venv\Scripts\activate             # macOS/Linux: source .venv/bin/activate
pip install -e .
python -m agent_monitor            # or: agent-monitor
```

Open **http://127.0.0.1:8765**.

### Run it from the tray (Windows)

To start the monitor without a terminal, install the tray extra and create
the shortcuts once:

```bash
.venv\Scripts\python.exe -m pip install -e ".[tray]"
powershell -ExecutionPolicy Bypass -File scripts\install_shortcut.ps1
```

This adds **agent-monitor** to the Start Menu and the desktop
(`-NoDesktop` skips the desktop one, `-Remove` deletes both). Opening it:

- starts the server with no console window and puts an icon in the
  notification area (the arrow next to the clock);
- opens the dashboard in your browser;
- clicking the icon opens the dashboard; its menu has **Quit**, which stops
  the server;
- if a monitor already runs on that port (a second launch, or the Docker
  container), it just opens the dashboard.

The shortcuts start in the repository folder, so they use the same database
and `.env` as `python -m agent_monitor`. Run the script again if you move the
repository. Without a console, server errors go to
`data/agent-monitor-tray.log`.

The shortcuts run `pythonw -m agent_monitor.tray` (Python with no console).
The extra also installs an `agent-monitor-tray` command, but on Windows pip
makes it an unsigned `.exe`, which security policies may block. The tray
uses [pystray](https://github.com/moses-palmer/pystray), which also supports
macOS and Linux, but it has only been tried on Windows.

### Try it without Claude Code

In a second terminal, replay two fictional sessions working at the same time,
plus one already ended (about 40 seconds):

```bash
python scripts/demo.py             # --speed 2 for faster, --speed 0 for instant
```

To start from an empty dashboard, point the server at a fresh database
first (and disable automatic T3 Code import if installed), for example
`AGENT_MONITOR_T3_ENABLED=false AGENT_MONITOR_DB_PATH=data/demo.db`.

### Connect T3 Code (automatic)

When T3 Code is installed locally (`~/.t3/userdata/statev2.sqlite`),
`agent-monitor` discovers and streams all T3 Code threads automatically
(Claude, Gemini/Antigravity, OpenCode, Codex, etc.) in strict read-only SQLite
mode (`?mode=ro`) — no hooks or per-project configuration required.

- On startup, existing T3 Code threads are imported with their original
  timestamps and checkpoints are persisted in `source_cursors`, so restarts
  never duplicate events.
- Claude Code hooks executed inside a T3 Code thread (`T3CODE_THREAD_ID`) are
  automatically deduplicated when the T3 Code reader knows that thread in the
  configured T3 database. To opt out for a nested standalone `claude` CLI
  invoked inside a T3 terminal, set `AGENT_MONITOR_HOOK_ALLOW_IN_T3=1`.

### Connect Claude Code

The hook is enabled **per project**, only where you want it. Your global
Claude Code configuration is not touched.

1. In the project you want to monitor, create `.claude/settings.local.json`
   with the content of [`hooks/settings.example.json`](hooks/settings.example.json).
2. Replace `/ABSOLUTE/PATH/TO/agent-monitor` with the path to this repository.
   Use forward slashes, also on Windows: Claude Code runs hook commands in
   Git Bash there. Example: `C:/Users/you/agent-monitor`.
3. Make sure `.claude/settings.local.json` is git-ignored in that project.
   Claude Code only does this automatically for files it creates itself.

Start Claude Code in that project and its session appears on the dashboard.
Hooks only run in folders you have accepted in Claude Code's workspace trust
dialog.

To monitor a **single session** instead, pass the file when you start it:

```bash
claude --settings /path/to/your-hooks.json
```

The hook uses only the Python standard library and runs with your system
Python, so it needs no virtualenv. If the monitor is not running, the hook
fails silently in the background and Claude Code is not affected.

## Docker

```bash
docker build -t agent-monitor .
docker run -d --name agent-monitor \
  -p 127.0.0.1:8765:8765 \
  -v agent-monitor-data:/data \
  agent-monitor
```

- **`-p 127.0.0.1:8765:8765`** publishes the port on your machine only.
  Inside the container the server must listen on all interfaces, so this is
  what keeps the monitor private. Event payloads can contain code and
  secrets from tool inputs.
- **`-v agent-monitor-data:/data`** keeps the database in a named volume, so
  it survives when the container is recreated.
- To also read T3 Code threads from inside Docker on Linux, mount the T3 Code
  userdata folder read-only (the whole directory, so SQLite can read
  `-wal`/`-shm`):
  `-v "$HOME/.t3/userdata:/t3:ro" -e AGENT_MONITOR_T3_DB_PATH=/t3/statev2.sqlite`.
  Note: SQLite WAL mode requires shared memory on the same host kernel, so a
  `:ro` bind mount through Docker Desktop's VM on Windows or macOS may fail or
  show stale reads — running `agent-monitor` natively is recommended there.

The image:

- is built in two stages and installs the project from a wheel;
- runs as an unprivileged user;
- has a health check;
- shuts down cleanly on `docker stop`, even with dashboards connected.

## Configuration

### Server

Set these in the environment or in a `.env` file (copy
[`.env.example`](.env.example)).

| Variable | Default | Purpose |
|---|---|---|
| `AGENT_MONITOR_HOST` | `127.0.0.1` | Interface to listen on |
| `AGENT_MONITOR_PORT` | `8765` | Port for the API and the dashboard |
| `AGENT_MONITOR_DB_PATH` | `data/agent_monitor.db` | SQLite database file |
| `AGENT_MONITOR_STALE_AFTER_SECONDS` | `600` | A working session silent for this long is shown as `Stale` |
| `AGENT_MONITOR_ENDED_AFTER_SECONDS` | `7200` | Any session silent for this long is shown as `Ended` |
| `AGENT_MONITOR_HIDE_AFTER_SECONDS` | `86400` | `GET /agents` leaves out sessions silent for this long |
| `AGENT_MONITOR_T3_ENABLED` | `true` | Enable read-only polling of T3 Code's `statev2.sqlite` |
| `AGENT_MONITOR_T3_DB_PATH` | `~/.t3/userdata/statev2.sqlite` | Path to T3 Code's SQLite database |
| `AGENT_MONITOR_T3_POLL_INTERVAL_SECONDS` | `0.5` | Seconds between T3 Code SQLite polls |

### Hook

Set these in the environment of the hook command.

| Variable | Default | Purpose |
|---|---|---|
| `AGENT_MONITOR_URL` | `http://127.0.0.1:8765/events` | Where to send events |
| `AGENT_MONITOR_HOOK_TIMEOUT` | `2` | Seconds before giving up |
| `AGENT_MONITOR_HOOK_LOG` | unset | File to append errors to, for troubleshooting |

## Status and activity

Each session has a **status**, worked out from its events, and an
**activity**, the word the dashboard shows, worked out from the status.

### Status

Each session's status comes from its latest **main-agent** event. Subagent
events don't change it: while a subagent works, the main agent is still
inside its `Agent` tool call.

| Status | Shown when the last relevant event is |
|---|---|
| `idle` | `SessionStart`, `Stop`, or an idle notification |
| `working` | `UserPromptSubmit`, `PostToolUse`, `PostToolUseFailure` |
| `running_tool` | `PreToolUse` (the activity says what kind of tool) |
| `waiting_input` | a permission-prompt notification |
| `ended` | `SessionEnd`, or no event at all for `ENDED_AFTER_SECONDS` |
| `stale` | `working` or `running_tool`, but no event for `STALE_AFTER_SECONDS` |
| `unknown` | no event the monitor knows how to interpret yet |

`SessionEnd` is not guaranteed: closing a terminal or killing the process
skips it, and T3 Code never sends one. Without the `ENDED_AFTER_SECONDS`
rule such sessions would stay `idle` or `stale` forever.

Subagents are tracked from `SubagentStart` and `SubagentStop`. Session and
subagent events share the same `session_id` and differ only by `agent_id`.

- A subagent that never sends its `SubagentStop` (it was cut off, or T3 Code
  has no end for it) turns `Stale` after `STALE_AFTER_SECONDS`. A stale
  subagent no longer counts as running, so its session can move to *At rest*.
- Claude Code runs some internal helpers, such as the one that suggests your
  next reply, as subagents. They send only an untyped `SubagentStop`, with no
  start and no tools, and are not shown as subagents. Their event stays in
  the timeline. This rule is inferred from observed events, so it is kept
  narrow: a type or any other event makes it a real subagent.

### Activity

Hooks say *which* tool runs, never *why*, so the activity is a heuristic:
it names the kind of tool running. Subagents get an activity the same way,
from their own events.

| Activity | When |
|---|---|
| `Researching` | running `Read`, `Grep`, `Glob`, `WebSearch`, `WebFetch` or `LSP` |
| `Coding` | running `Edit`, `Write` or `NotebookEdit` |
| `Running` | running `Bash` or `PowerShell` |
| `Delegating` | running `Agent` (called `Task` before Claude Code 2.1.63) |
| `Working` | running any other tool, MCP tools included |
| `Thinking` | `working`, with no tool running |
| `Waiting for you` | `waiting_input` |
| `Finished` | `idle`, and the last turn ended with `Stop` |
| `Idle` | `idle` before any prompt (a fresh session) |
| `Stale`, `Ended` | the status of the same name |

The table lives in [`TOOL_ACTIVITY`](src/agent_monitor/status.py); extend it
to classify more tools.

**Live detail.** While a tool runs, the summary's `detail` says what it works
on: the first non-empty of `command`, `file_path`, `notebook_path`,
`pattern`, `url`, `query`, `path`, `description` or `prompt` in its input,
on one line and cut to 200 characters. It is the raw input, so it can
contain secrets, like the timeline; another reason the server only listens
on `127.0.0.1`.

**Turn stats** (`turn` in the summary) cover the main agent's latest turn,
from its prompt to its `Stop`, subagents included: distinct files changed
by successful coding tools, commands run and searches made (failed ones
included: they still ran), and subagents started.

**Failed steps** are `PostToolUseFailure` events in the current turn,
subagents included. They stay visible until the next prompt, even if the
agent recovered, so a failure you didn't see is not lost.

## API

Interactive docs are at **http://127.0.0.1:8765/docs**.

| Method | Path | Description |
|---|---|---|
| `POST` | `/events` | Receive a hook event (body: the hook's JSON input) |
| `GET` | `/agents` | Current state of recent sessions, most recent first (`?all=true` includes those hidden by `HIDE_AFTER_SECONDS`) |
| `GET` | `/agents/{session_id}/events` | Event timeline of one session |
| `GET` | `/stream` | Live feed of new events ([Server-Sent Events](https://developer.mozilla.org/en-US/docs/Web/API/Server-sent_events)) |
| `GET` | `/health` | Liveness check |

Each `/stream` message is an `agent_event` whose `data` is
`{"event": <stored event>, "agent": <updated session summary>}`:

```bash
curl -N http://127.0.0.1:8765/stream
```

## Design decisions

- **The hook must never hurt the agent.**
  - [`send_event.py`](hooks/send_event.py) runs as an `async` hook and always
    exits 0.
  - Claude Code does not enforce `timeout` on async hooks, so the script's
    own 2-second timeout is what bounds it.
  - It ignores `HTTP_PROXY`, so payloads never leave the machine through a
    proxy.
- **A permissive event model.** Claude Code adds hook events and fields over
  time. [`HookEvent`](src/agent_monitor/models.py) requires only `session_id`
  and `hook_event_name`, keeps unknown fields, and stores the raw payload.
  Very long strings are truncated before storage.
- **Status is a pure function.** [`compute_status`](src/agent_monitor/status.py)
  takes the events and "now" as arguments. It does no I/O and never reads the
  clock itself, so every rule is tested with exact timestamps and no mocks.
- **Sync where it blocks, async where it must.** `sqlite3` is blocking:
  - read endpoints are plain `def`, so FastAPI runs them in a thread pool;
  - `POST /events` is `async def`, because it publishes to `asyncio` queues
    that must be used from the event loop. Its database work runs in the
    thread pool explicitly.
- **Backpressure: slow clients are dropped, not waited for.** Each dashboard
  gets a bounded queue ([`broadcaster.py`](src/agent_monitor/broadcaster.py)).
  A frozen browser tab is disconnected instead of blocking the hooks. When it
  reconnects, it reloads the current state.
- **Clean shutdown with open streams.** uvicorn waits for open responses
  *before* running the app's shutdown hooks, and SSE responses never end.
  [`MonitorServer`](src/agent_monitor/server.py) closes the streams first, so
  Ctrl+C and `docker stop` take about a second instead of hanging.
- **Animations show only what hooks prove.** Hooks report who delegated to
  whom and when each subagent finished, not what data passed between them.
  So the flows show exactly that: a stream while a subagent runs and one
  packet back when it ends. Only changes seen live animate, never a page
  load, and nothing moves under `prefers-reduced-motion`. The design rules
  are in [`DESIGN.md`](DESIGN.md), the product brief in
  [`PRODUCT.md`](PRODUCT.md).
- **XSS-safe rendering.** Prompts and commands are untrusted text. The
  dashboard inserts everything with `textContent`, and a test fails if
  [`app.js`](src/agent_monitor/static/app.js) ever uses an HTML-parsing API.

## Development

```bash
pip install -e ".[dev]"
cp .env.example .env               # optional

ruff check . && ruff format --check .
pytest
```

Every pull request goes through CI ([GitHub Actions](.github/workflows/ci.yml)):

- lint and the test suite on Python 3.12 and 3.14;
- a check that the built wheel ships the dashboard;
- building the Docker image and smoke-testing the running container.

```
src/agent_monitor/
  api.py            FastAPI app: REST endpoints, SSE stream, dashboard
  models.py         Pydantic models for hook events
  storage.py        SQLite event store and source cursor persistence
  status.py         Session and subagent status (pure functions)
  t3code.py         Read-only T3 Code statev2.sqlite reader & translator
  sse.py            SSE message format and per-client stream
  broadcaster.py    In-memory fan-out to connected clients
  server.py         uvicorn server with clean SSE shutdown
  config.py         Settings from the environment / .env
  tray.py           System tray launcher (optional "tray" extra)
  static/           Dashboard (HTML, CSS, vanilla JS)
hooks/              Claude Code hook script and example settings
scripts/demo.py     Replays fictional sessions for demos
scripts/install_shortcut.ps1   Windows shortcuts for the tray launcher
tests/              pytest suite, including real-server integration tests
```

**Out of scope:**

- authentication and multiple users: it is a local, single-user tool;
- cloud deployment;
- frontend frameworks.

The phase-by-phase history is in [PROJECT_STATUS.md](PROJECT_STATUS.md).

## License

[MIT](LICENSE)
