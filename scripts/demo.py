#!/usr/bin/env python3
"""Replay five fictional agent sessions, working at once, against a running agent-monitor.

Lets anyone see the dashboard working without setting up Claude Code, and
produces clean data for screenshots and the README's GIF. The projects,
prompts and paths are made up.

What it shows, in about 35 seconds at normal speed:

- weather-app (Claude Opus) delegates to three subagents that work in
  parallel. One of them fails a test run, fixes the test and retries. Then
  the main agent needs a permission before it can finish.
- portfolio-site (Claude Sonnet) fixes a layout bug and finishes first, rests
  for a while, then gets a second prompt and comes back to Live.
- api-gateway (Gemini, as T3 Code reports it) thinks, searches, starts
  Redis, edits code and runs the tests on its own.
- docs-site (Claude Haiku) hands a research job to one subagent, searches
  the web and writes a guide.
- notes-cli has already ended, so the "At rest" list is not empty.

Each session is written as its own track, with pauses measured inside that
track; ``build_scenario`` interleaves the tracks by time, the way real
sessions overlap.

    python scripts/demo.py                 # real-time-ish pacing
    python scripts/demo.py --speed 3       # three times faster
    python scripts/demo.py --speed 0       # no pauses (used by the tests)

Standard library only.
"""

import argparse
import json
import sys
import time
import urllib.error
import urllib.request
import uuid

DEFAULT_URL = "http://127.0.0.1:8765/events"

WEATHER = {
    "name": "weather-app",
    "cwd": "/home/dev/projects/weather-app",
    "provider": "claude",
    "model": "opus-5-5",
}
PORTFOLIO = {
    "name": "portfolio-site",
    "cwd": "/home/dev/projects/portfolio-site",
    "provider": "claude",
    "model": "sonnet-5-5",
}
GATEWAY = {
    "name": "api-gateway",
    "cwd": "/home/dev/projects/api-gateway",
    "provider": "antigravity",
    "model": "gemini-4-neon",
}
DOCS = {
    "name": "docs-site",
    "cwd": "/home/dev/projects/docs-site",
    "provider": "claude",
    "model": "haiku-5-5",
}
NOTES = {
    "name": "notes-cli",
    "cwd": "/home/dev/projects/notes-cli",
    "provider": "claude",
    "model": "sonnet-5-5",
}
PROJECTS = (WEATHER, PORTFOLIO, GATEWAY, DOCS, NOTES)

Beat = tuple[float, dict]  # (pause since the track's previous event, event fields)
Step = tuple[float, dict, dict]  # (pause before, project, event fields)


# ---- Event builders. ``agent`` is a subagent; without it, the main agent. ----


def subagent(agent_type: str) -> dict:
    return {"agent_id": "agent-" + uuid.uuid4().hex[:12], "agent_type": agent_type}


def start() -> dict:
    return {"hook_event_name": "SessionStart", "source": "startup"}


def spawn(agent: dict) -> dict:
    return {"hook_event_name": "SubagentStart", **agent}


def pre(tool: str, agent: dict | None = None, **tool_input: str) -> dict:
    return {
        "hook_event_name": "PreToolUse",
        **(agent or {}),
        "tool_name": tool,
        "tool_input": tool_input,
        "tool_use_id": uuid.uuid4().hex,
    }


def post(tool: str, agent: dict | None = None) -> dict:
    return {"hook_event_name": "PostToolUse", **(agent or {}), "tool_name": tool}


def failure(tool: str, agent: dict | None = None, *, error: str, **tool_input: str) -> dict:
    return {
        "hook_event_name": "PostToolUseFailure",
        **(agent or {}),
        "tool_name": tool,
        "tool_input": tool_input,
        "error": error,
    }


def prompt(text: str) -> dict:
    return {"hook_event_name": "UserPromptSubmit", "prompt": text}


def stop(message: str, agent: dict | None = None) -> dict:
    name = "SubagentStop" if agent else "Stop"
    return {"hook_event_name": name, **(agent or {}), "last_assistant_message": message}


def permission(tool: str) -> dict:
    return {
        "hook_event_name": "Notification",
        "notification_type": "permission_prompt",
        "message": f"Claude needs your permission to use {tool}",
    }


# ---- One track per session. ----


def notes_track() -> list[Beat]:
    """An earlier session, already over."""
    return [
        (0.0, start()),
        (0.0, prompt("Add a --json flag to the list command")),
        (0.0, stop("Added --json to `notes list`, with a test.")),
        (0.0, {"hook_event_name": "SessionEnd", "reason": "prompt_input_exit"}),
    ]


def weather_track() -> list[Beat]:
    """Three subagents in parallel, one failure and retry, then a permission."""
    helpers = subagent("Explore")
    docs = subagent("Explore")
    tests = subagent("general-purpose")
    pytest_forecast = "pytest tests/test_forecast.py -q"
    return [
        (0.0, start()),
        (0.8, prompt("Add a 5-day forecast endpoint with tests")),
        (1.2, pre("Read", file_path="src/api/routes.py")),
        (1.0, post("Read")),
        (0.6, pre("Agent", description="Find existing forecast helpers")),
        (0.3, spawn(helpers)),
        (0.6, pre("Agent", description="Check the provider's daily forecast API")),
        (0.3, spawn(docs)),
        (0.6, pre("Agent", description="Write tests for GET /forecast")),
        (0.3, spawn(tests)),
        (0.4, pre("Grep", helpers, pattern="def get_forecast")),
        (0.4, pre("WebFetch", docs, url="https://api.example.com/docs/forecast")),
        (0.4, pre("Read", tests, file_path="tests/conftest.py")),
        (1.4, post("Grep", helpers)),
        (0.4, pre("Read", helpers, file_path="src/services/weather.py")),
        (0.6, post("Read", tests)),
        (0.4, pre("Write", tests, file_path="tests/test_forecast.py")),
        (0.8, post("WebFetch", docs)),
        (1.0, post("Read", helpers)),
        (0.6, stop("get_forecast() already exists in services/weather.py", helpers)),
        (1.6, post("Write", tests)),
        (0.4, pre("Bash", tests, command=pytest_forecast)),
        # The test writer's first run fails; it fixes the test and retries.
        (
            1.2,
            failure(
                "Bash",
                tests,
                command=pytest_forecast,
                error="1 failed: KeyError 'daily' in test_five_days",
            ),
        ),
        (0.8, stop("The API returns `daily`, capped at 7 days.", docs)),
        (0.6, pre("Edit", tests, file_path="tests/test_forecast.py")),
        (0.8, post("Edit", tests)),
        (0.4, pre("Bash", tests, command=pytest_forecast)),
        (2.0, post("Bash", tests)),
        (0.6, stop("4 tests for GET /forecast, all passing.", tests)),
        # The three parallel Agent calls return together.
        (0.4, post("Agent")),
        (0.1, post("Agent")),
        (0.1, post("Agent")),
        # It wires the endpoint up and needs a permission to run the suite.
        (0.8, pre("Edit", file_path="src/api/routes.py")),
        (1.0, post("Edit")),
        (0.6, pre("Bash", command="pytest -q")),
        (0.5, permission("Bash")),
        (3.5, post("Bash")),
        (0.8, stop("Added GET /forecast?days=5 with 4 tests, all passing.")),
    ]


def portfolio_track() -> list[Beat]:
    """A quick fix, a rest, then a second prompt brings it back."""
    return [
        (0.0, start()),
        (0.6, prompt("Fix the contact form layout on mobile")),
        (1.0, pre("Read", file_path="src/components/ContactForm.tsx")),
        (1.0, post("Read")),
        (0.8, pre("Edit", file_path="src/components/ContactForm.module.css")),
        (1.4, post("Edit")),
        (0.6, pre("Bash", command="npm test -- ContactForm")),
        (2.2, post("Bash")),
        (0.6, stop("The form now stacks its fields below 480px. Tests pass.")),
        # A second turn after a pause.
        (9.0, prompt("Now add a dark mode toggle to the header")),
        (1.2, pre("Grep", pattern="prefers-color-scheme")),
        (0.8, post("Grep")),
        (0.5, pre("Edit", file_path="src/components/Header.tsx")),
        (1.3, post("Edit")),
        (0.4, pre("Write", file_path="src/hooks/useTheme.ts")),
        (1.4, post("Write")),
        (0.8, stop("Added a theme toggle that remembers the choice.")),
    ]


def gateway_track() -> list[Beat]:
    """Works alone: thinks, searches, runs a container, edits and tests."""
    return [
        (0.0, start()),
        (0.6, prompt("Move the rate limiter's counters to Redis")),
        (2.2, pre("Grep", pattern="type RateLimiter")),
        (0.8, post("Grep")),
        (0.4, pre("Read", file_path="internal/ratelimit/limiter.go")),
        (0.9, post("Read")),
        (0.5, pre("Bash", command="docker compose up -d redis")),
        (2.4, post("Bash")),
        (0.5, pre("Write", file_path="internal/ratelimit/redis_store.go")),
        (1.4, post("Write")),
        (0.4, pre("Edit", file_path="internal/ratelimit/limiter.go")),
        (1.2, post("Edit")),
        (0.5, pre("Bash", command="go test ./internal/ratelimit/...")),
        (2.8, post("Bash")),
        (0.5, pre("Edit", file_path="config/gateway.yaml")),
        (0.9, post("Edit")),
        (0.8, stop("Counters live in Redis now; limiter tests pass.")),
    ]


def docs_track() -> list[Beat]:
    """One research subagent, a web search, then writing and a build."""
    changes = subagent("Explore")
    return [
        (0.0, start()),
        (0.6, prompt("Write a migration guide for v2")),
        (2.4, pre("Agent", description="Collect breaking changes since v1")),
        (0.3, spawn(changes)),
        (0.4, pre("Read", changes, file_path="CHANGELOG.md")),
        (1.0, post("Read", changes)),
        (0.4, pre("Grep", changes, pattern="BREAKING")),
        (1.2, post("Grep", changes)),
        (0.6, stop("7 breaking changes, 3 of them in the config format.", changes)),
        (0.3, post("Agent")),
        (0.6, pre("WebSearch", query="writing a good migration guide")),
        (1.6, post("WebSearch")),
        (0.6, pre("Write", file_path="docs/migration/v2.md")),
        (2.0, post("Write")),
        (0.5, pre("Bash", command="mkdocs build --strict")),
        (2.2, post("Bash")),
        (0.8, stop("docs/migration/v2.md covers all 7 changes, with examples.")),
    ]


def build_scenario() -> list[Step]:
    """Steps in the order they are sent, each track starting at its own time."""
    tracks = [
        (0.0, NOTES, notes_track()),
        (0.5, WEATHER, weather_track()),
        (1.4, PORTFOLIO, portfolio_track()),
        (2.6, GATEWAY, gateway_track()),
        (5.0, DOCS, docs_track()),
    ]
    timed: list[tuple[float, int, dict, dict]] = []
    for offset, project, beats in tracks:
        at = offset
        for pause, fields in beats:
            at += pause
            # The index keeps events at the same instant in track order.
            timed.append((at, len(timed), project, fields))
    timed.sort(key=lambda item: (item[0], item[1]))

    steps: list[Step] = []
    previous = 0.0
    for at, _, project, fields in timed:
        steps.append((round(at - previous, 3), project, fields))
        previous = at
    return steps


def send(url: str, event: dict) -> None:
    request = urllib.request.Request(
        url,
        data=json.dumps(event).encode(),
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    with urllib.request.urlopen(request, timeout=5) as response:
        response.read()


def run(url: str, speed: float) -> None:
    session_ids = {project["name"]: str(uuid.uuid4()) for project in PROJECTS}
    for pause, project, fields in build_scenario():
        if speed > 0:
            time.sleep(pause / speed)
        session_id = session_ids[project["name"]]
        event = {
            "session_id": session_id,
            "cwd": project["cwd"],
            "transcript_path": f"~/.claude/projects/demo/{session_id}.jsonl",
            "provider": project["provider"],
            "model": project["model"],
            **fields,
        }
        send(url, event)
        who = f"{project['name']}" + (f" [{fields['agent_type']}]" if "agent_id" in fields else "")
        print(f"{who:<32} {fields['hook_event_name']:<18} {fields.get('tool_name', '')}")


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument(
        "--url", default=DEFAULT_URL, help=f"events endpoint (default {DEFAULT_URL})"
    )
    parser.add_argument(
        "--speed", type=float, default=1.0, help="pacing multiplier; 0 disables pauses"
    )
    args = parser.parse_args(argv)
    try:
        run(args.url, args.speed)
    except urllib.error.URLError as exc:
        print(f"Could not reach agent-monitor at {args.url}: {exc}", file=sys.stderr)
        print("Start it first with: python -m agent_monitor", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
