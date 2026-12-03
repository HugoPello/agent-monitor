"""Derive an agent's current state from its event history.

Everything here is a pure function of the events (plus "now"), with no I/O,
so the rules are easy to read and to test in isolation.

Key rule: the *session* status only looks at main-agent events
(``agent_id is None``). While a subagent runs, the main agent is inside an
``Agent`` tool call, so it is still "running a tool"; letting subagent events
drive the session status would make it flicker.
"""

from collections.abc import Callable, Sequence
from dataclasses import dataclass, replace
from datetime import datetime, timedelta
from enum import StrEnum

from pydantic import BaseModel, Field

from agent_monitor.models import StoredEvent


class AgentStatus(StrEnum):
    IDLE = "idle"
    WORKING = "working"
    RUNNING_TOOL = "running_tool"
    WAITING_INPUT = "waiting_input"
    ENDED = "ended"
    STALE = "stale"
    UNKNOWN = "unknown"  # no event we know how to interpret yet


class SubagentStatus(StrEnum):
    RUNNING = "running"
    DONE = "done"


# Event name -> status it implies. Events not listed here are skipped.
_EVENT_STATUS: dict[str, AgentStatus] = {
    "SessionStart": AgentStatus.IDLE,
    "UserPromptSubmit": AgentStatus.WORKING,
    "PreToolUse": AgentStatus.RUNNING_TOOL,
    "PostToolUse": AgentStatus.WORKING,
    "PostToolUseFailure": AgentStatus.WORKING,
    "Stop": AgentStatus.IDLE,
    "SessionEnd": AgentStatus.ENDED,
}

# Notification events depend on their `notification_type`.
_NOTIFICATION_STATUS: dict[str, AgentStatus] = {
    "permission_prompt": AgentStatus.WAITING_INPUT,
    "idle_prompt": AgentStatus.IDLE,
}

# Only these can become stale: an idle or waiting agent is silent on purpose.
_ACTIVE = {AgentStatus.WORKING, AgentStatus.RUNNING_TOOL}


class Activity(StrEnum):
    """What an agent is doing, coarse enough to read at a glance.

    A heuristic layered on top of ``AgentStatus``: hooks tell us *which* tool
    runs, never *why*, so "researching" really means "running a tool that
    usually reads". Keeping it derived from the status reuses the status
    rules (stale, waiting, subagents not driving the session) unchanged.
    """

    IDLE = "idle"  # nothing asked yet (fresh session)
    FINISHED = "finished"  # finished its turn: the next move is the user's
    THINKING = "thinking"  # working, no tool running
    RESEARCHING = "researching"
    CODING = "coding"
    RUNNING = "running"  # shell commands
    DELEGATING = "delegating"  # inside an Agent tool call
    WORKING = "working"  # a tool we don't classify (MCP tools included)
    WAITING_INPUT = "waiting_input"
    STALE = "stale"
    ENDED = "ended"


# Tool name -> activity while that tool runs. Names are the exact strings
# from the Claude Code tools reference (code.claude.com/docs/en/tools-reference).
# Anything not listed, including MCP tools (``mcp__<server>__<tool>``), falls
# back to Activity.WORKING. Extend this table to classify more tools.
TOOL_ACTIVITY: dict[str, Activity] = {
    "Read": Activity.RESEARCHING,
    "Grep": Activity.RESEARCHING,
    "Glob": Activity.RESEARCHING,
    "WebSearch": Activity.RESEARCHING,
    "WebFetch": Activity.RESEARCHING,
    "LSP": Activity.RESEARCHING,
    "Edit": Activity.CODING,
    "Write": Activity.CODING,
    "NotebookEdit": Activity.CODING,
    "FileChange": Activity.CODING,
    "Bash": Activity.RUNNING,
    "PowerShell": Activity.RUNNING,
    "Command": Activity.RUNNING,
    "Agent": Activity.DELEGATING,
    "Task": Activity.DELEGATING,  # the Agent tool's name before Claude Code 2.1.63
    "delegate_task": Activity.DELEGATING,
    "invoke_subagent": Activity.DELEGATING,
}

# Activity for every status that is not "running a tool".
_STATUS_ACTIVITY: dict[AgentStatus, Activity] = {
    AgentStatus.IDLE: Activity.IDLE,
    AgentStatus.WORKING: Activity.THINKING,
    AgentStatus.WAITING_INPUT: Activity.WAITING_INPUT,
    AgentStatus.ENDED: Activity.ENDED,
    AgentStatus.STALE: Activity.STALE,
    AgentStatus.UNKNOWN: Activity.IDLE,
}


def activity_for(
    status: AgentStatus, tool_name: str | None, *, turn_finished: bool = False
) -> Activity:
    """The activity implied by a status and the tool running, if any.

    ``turn_finished`` tells an idle agent that has answered (FINISHED) from
    one that was never asked anything (IDLE).
    """
    if status is AgentStatus.RUNNING_TOOL:
        return TOOL_ACTIVITY.get(tool_name or "", Activity.WORKING)
    if status is AgentStatus.IDLE and turn_finished:
        return Activity.FINISHED
    return _STATUS_ACTIVITY[status]


# Fields of a tool's input that best say what it is working on, in order.
# Names come from Claude Code's tool inputs (NotebookEdit uses notebook_path);
# T3 Code inputs are mostly normalised to the same names, but a raw command
# execution can still carry PowerShell's CommandLine.
_DETAIL_KEYS = (
    "command",
    "CommandLine",
    "file_path",
    "notebook_path",
    "pattern",
    "url",
    "query",
    "path",
    "description",
    "prompt",
)
DETAIL_MAX_LENGTH = 200


def tool_detail(tool_input: object) -> str | None:
    """What a tool call works on (a file, a command, a search), on one line.

    Shown on the dashboard while the tool runs. It is the raw input, so it
    can contain secrets; the server only listens on 127.0.0.1 for this reason.
    """
    if not isinstance(tool_input, dict):
        return None
    for key in _DETAIL_KEYS:
        value = tool_input.get(key)
        if isinstance(value, str) and value.strip():
            flat = " ".join(value.split())
            if len(flat) > DETAIL_MAX_LENGTH:
                flat = flat[: DETAIL_MAX_LENGTH - 1] + "…"
            return flat
    return None


# Events that open or close a turn of the conversation.
_TURN_BOUNDARIES = {"SessionStart", "UserPromptSubmit", "Stop"}


def turn_finished(main_events: Sequence[StoredEvent]) -> bool:
    """Whether the main agent's latest turn ended with ``Stop``.

    Looks at the last turn boundary rather than the last event, so an
    ``idle_prompt`` notification arriving after the ``Stop`` keeps the turn
    finished, while a fresh ``SessionStart`` does not count as one.
    """
    for event in reversed(main_events):
        if event.hook_event_name in _TURN_BOUNDARIES:
            return event.hook_event_name == "Stop"
    return False


@dataclass(frozen=True)
class StatusResult:
    status: AgentStatus
    current_tool: str | None = None
    turn_finished: bool = False
    detail: str | None = None  # what the running (or stuck) tool works on

    @property
    def activity(self) -> Activity:
        return activity_for(self.status, self.current_tool, turn_finished=self.turn_finished)


def status_from_event(event: StoredEvent) -> AgentStatus | None:
    """The status a single event implies, or ``None`` if it says nothing."""
    if event.hook_event_name == "Notification":
        return _NOTIFICATION_STATUS.get(event.payload.get("notification_type", ""))
    return _EVENT_STATUS.get(event.hook_event_name)


def subagent_status_from_event(event: StoredEvent) -> AgentStatus | None:
    """Like ``status_from_event``, plus the events that bracket a subagent.

    Kept separate on purpose: ``SubagentStop`` must never end the *session*.
    """
    if event.hook_event_name == "SubagentStart":
        return AgentStatus.WORKING
    if event.hook_event_name == "SubagentStop":
        return AgentStatus.ENDED
    return status_from_event(event)


def _latest_status(
    events: Sequence[StoredEvent],
    interpret: Callable[[StoredEvent], AgentStatus | None],
    last_seen: datetime,
    now: datetime,
    stale_after: timedelta,
) -> StatusResult:
    """Status from the newest event ``interpret`` understands.

    ``last_seen`` is when the agent last showed any sign of life; an active
    agent silent for longer than ``stale_after`` is reported as stale.
    """
    for event in reversed(events):
        status = interpret(event)
        if status is None:
            continue  # an event we don't interpret: look further back

        running = status is AgentStatus.RUNNING_TOOL
        current_tool = event.tool_name if running else None
        detail = tool_detail(event.payload.get("tool_input")) if running else None
        if status in _ACTIVE and now - last_seen > stale_after:
            # Keep the detail: "stuck on pytest" is the useful part of stale.
            return StatusResult(AgentStatus.STALE, current_tool, detail=detail)
        return StatusResult(status, current_tool, detail=detail)

    return StatusResult(AgentStatus.UNKNOWN)


def is_expired(last_seen: datetime, now: datetime, ended_after: timedelta | None) -> bool:
    """Whether a session silent since ``last_seen`` should count as ended.

    ``SessionEnd`` is not guaranteed: closing a terminal, a crash or a source
    that never sends it (T3 Code) leaves a session "idle" or "stale" forever.
    Long silence is the only signal left, so past ``ended_after`` we assume
    the session is gone. ``None`` disables the rule.
    """
    return ended_after is not None and now - last_seen > ended_after


def compute_status(
    events: Sequence[StoredEvent],
    now: datetime,
    stale_after: timedelta,
    ended_after: timedelta | None = None,
) -> StatusResult:
    """Current status of a session, given its events oldest first."""
    if not events:
        return StatusResult(AgentStatus.UNKNOWN)

    main_events = [e for e in events if e.agent_id is None]  # see module docstring
    # Any activity (subagents included) proves the session is alive.
    last_seen = max(e.received_at for e in events)
    finished = turn_finished(main_events)
    if is_expired(last_seen, now, ended_after):
        return StatusResult(AgentStatus.ENDED, turn_finished=finished)
    result = _latest_status(main_events, status_from_event, last_seen, now, stale_after)
    return replace(result, turn_finished=finished)


def _latest_str(events: Sequence[StoredEvent], key: str) -> str | None:
    """Return the newest non-empty string value for ``key`` in ``events``."""
    for event in reversed(events):
        value = event.payload.get(key)
        if isinstance(value, str) and value:
            return value
    return None


class SubagentSummary(BaseModel):
    agent_id: str
    agent_type: str | None
    status: SubagentStatus
    activity: Activity
    started_at: datetime
    last_event_at: datetime
    failed_steps: int  # failed tool calls by this subagent (it lives within one turn)
    provider: str | None = None
    model: str | None = None
    detail: str | None = None  # what its running tool works on


def _summarize_subagent(
    agent_id: str,
    own_events: Sequence[StoredEvent],
    now: datetime,
    stale_after: timedelta,
    session_ended: bool = False,
) -> SubagentSummary:
    """Summary of one subagent from its own events (non-empty, oldest first).

    ``session_ended``: the session expired, so nothing in it is still running.
    """
    last_seen = max(e.received_at for e in own_events)
    done = any(e.hook_event_name == "SubagentStop" for e in own_events)
    detail = None
    if done or session_ended:
        activity = Activity.ENDED
    else:
        result = _latest_status(own_events, subagent_status_from_event, last_seen, now, stale_after)
        activity = result.activity
        detail = result.detail
    agent_type = next(
        (e.payload["agent_type"] for e in own_events if e.payload.get("agent_type")), None
    )
    return SubagentSummary(
        agent_id=agent_id,
        agent_type=agent_type,
        # An expired session's unfinished subagent never returned, but it is
        # not running either; DONE lets the session fold into "At rest".
        status=SubagentStatus.DONE if done or session_ended else SubagentStatus.RUNNING,
        activity=activity,
        started_at=min(e.received_at for e in own_events),
        last_event_at=last_seen,
        failed_steps=sum(e.hook_event_name == "PostToolUseFailure" for e in own_events),
        provider=_latest_str(own_events, "provider"),
        model=_latest_str(own_events, "model"),
        detail=detail,
    )


def compute_subagents(
    events: Sequence[StoredEvent],
    now: datetime,
    stale_after: timedelta,
    session_ended: bool = False,
) -> list[SubagentSummary]:
    """Subagents seen in a session, in the order they first appeared.

    A subagent is ``running`` until its ``SubagentStop`` arrives. Its activity
    comes from its own latest event; a running subagent silent for longer
    than ``stale_after`` is stale (e.g. its ``SubagentStop`` was never sent).
    Claude Code's own helpers are left out (see ``_is_internal_helper``).
    """
    by_agent: dict[str, list[StoredEvent]] = {}
    for event in events:
        if event.agent_id is not None:
            by_agent.setdefault(event.agent_id, []).append(event)
    return [
        _summarize_subagent(agent_id, own, now, stale_after, session_ended)
        for agent_id, own in by_agent.items()
        if not _is_internal_helper(own)
    ]


def _is_internal_helper(own_events: Sequence[StoredEvent]) -> bool:
    """Whether a "subagent" is one of Claude Code's own helpers, not delegated work.

    Claude Code runs small helpers (for example the one that suggests your
    next reply) as subagents. They report only a ``SubagentStop``: no
    ``SubagentStart``, no tool calls and an empty ``agent_type``. This is
    inferred from observed events, not documented, so the rule is narrow:
    any other event, or any type, makes it a real subagent.
    """
    return all(
        e.hook_event_name == "SubagentStop" and not e.payload.get("agent_type") for e in own_events
    )


def current_turn(events: Sequence[StoredEvent]) -> Sequence[StoredEvent]:
    """Events since the main agent's latest prompt (all of them if none yet).

    Subagent events in that span belong to the turn too: the main agent
    delegated them while answering that prompt.
    """
    for index in range(len(events) - 1, -1, -1):
        event = events[index]
        if event.agent_id is None and event.hook_event_name == "UserPromptSubmit":
            return events[index:]
    return events


@dataclass(frozen=True)
class Failures:
    count: int = 0
    main_count: int = 0
    last_at: datetime | None = None
    last_tool: str | None = None
    last_agent_type: str | None = None  # None: the main agent (or an unnamed subagent)


def compute_failures(events: Sequence[StoredEvent]) -> Failures:
    """Failed tool calls in the current turn, subagents included.

    Counted per turn on purpose: a failed step stays true until the user
    starts something new, even if the agent carried on afterwards.
    """
    failed = [e for e in current_turn(events) if e.hook_event_name == "PostToolUseFailure"]
    if not failed:
        return Failures()
    last = failed[-1]
    return Failures(
        count=len(failed),
        main_count=sum(1 for e in failed if e.agent_id is None),
        last_at=last.received_at,
        last_tool=last.tool_name,
        last_agent_type=last.payload.get("agent_type") if last.agent_id else None,
    )


class TurnStats(BaseModel):
    """What the current turn has done so far, subagents included.

    Counted from finished tool calls, grouped with the same table as the
    activity: "files" are what the coding tools changed (successful calls
    only: a failed edit changed nothing), "commands" what the shell tools ran
    and "searches" what the reading tools looked at (failed ones included:
    they still ran).
    """

    started_at: datetime | None = None  # the prompt that opened the turn, if seen
    ended_at: datetime | None = None  # the main agent's Stop (or SessionEnd)
    files: int = 0  # distinct files edited or written
    commands: int = 0
    searches: int = 0  # reads, searches and fetches
    subagents: int = 0


_TOOL_DONE = {"PostToolUse", "PostToolUseFailure"}
_TOOL_EVENTS = {"PreToolUse", *_TOOL_DONE}


def _edited_path(event: StoredEvent) -> str:
    """The file a coding tool changed, or a key unique to the call if unknown."""
    tool_input = event.payload.get("tool_input")
    if isinstance(tool_input, dict):
        for key in ("file_path", "notebook_path"):
            value = tool_input.get(key)
            if isinstance(value, str) and value:
                return value
    return f"#{event.id}"  # no path (some T3 Code file changes): count the call


def compute_turn_stats(events: Sequence[StoredEvent]) -> TurnStats:
    """Counters for the main agent's latest turn (see ``current_turn``).

    Without a prompt (the monitor started mid-session, or a source that sends
    none) the counts still cover everything seen, but there is no start time.
    """
    turn = current_turn(events)
    opener = turn[0] if turn else None
    stats = TurnStats()
    if opener and opener.hook_event_name == "UserPromptSubmit" and opener.agent_id is None:
        stats.started_at = opener.received_at

    files: set[str] = set()
    subagents: set[str] = set()
    for event in turn:
        name = event.hook_event_name
        if event.agent_id:
            subagents.add(event.agent_id)
        elif name == "Stop" or (name == "SessionEnd" and stats.ended_at is None):
            stats.ended_at = event.received_at
        elif name in _TOOL_EVENTS:
            # A Stop hook can block the stop: the main agent then keeps going.
            stats.ended_at = None
        if name not in _TOOL_DONE:
            continue
        kind = TOOL_ACTIVITY.get(event.tool_name or "")
        if kind is Activity.CODING:
            if name == "PostToolUse":  # a failed edit changed nothing
                files.add(_edited_path(event))
        elif kind is Activity.RUNNING:
            stats.commands += 1
        elif kind is Activity.RESEARCHING:
            stats.searches += 1
    stats.files = len(files)
    stats.subagents = len(subagents)
    return stats


def waiting_reason(events: Sequence[StoredEvent], status: AgentStatus) -> str | None:
    """What the session is waiting for: the permission prompt's own message.

    Only while it is actually waiting; ``None`` if the message is missing.
    """
    if status is not AgentStatus.WAITING_INPUT:
        return None
    for event in reversed(events):
        if event.agent_id is None and event.hook_event_name == "Notification":
            message = event.payload.get("message")
            return message if isinstance(message, str) and message else None
    return None


class AgentSummary(BaseModel):
    """One card on the dashboard: a session and its current state."""

    session_id: str
    status: AgentStatus
    activity: Activity
    current_tool: str | None  # kept for debugging; the dashboard shows activity
    cwd: str | None
    started_at: datetime
    last_event_at: datetime
    event_count: int
    subagents: list[SubagentSummary]
    # Why it needs you / what went wrong, so the stage can say it at a glance.
    waiting_reason: str | None
    failed_steps: int
    main_failed_steps: int = 0
    last_failure_at: datetime | None
    last_failure_tool: str | None
    last_failure_agent: str | None  # agent_type of the subagent that failed, if any
    provider: str | None = None
    model: str | None = None
    title: str | None = None
    detail: str | None = None  # what the main agent's running tool works on
    turn: TurnStats = Field(default_factory=TurnStats)


def build_summary(
    session_id: str,
    events: Sequence[StoredEvent],
    now: datetime,
    stale_after: timedelta,
    ended_after: timedelta | None = None,
) -> AgentSummary:
    """Summarise a session. ``events`` must be non-empty, oldest first."""
    main_events = [e for e in events if e.agent_id is None]
    result = compute_status(events, now, stale_after, ended_after)
    last_seen = max(e.received_at for e in events)
    expired = is_expired(last_seen, now, ended_after)
    # Most recent cwd wins: it can change during a session (CwdChanged).
    cwd = next((e.payload["cwd"] for e in reversed(events) if e.payload.get("cwd")), None)
    failures = compute_failures(events)
    return AgentSummary(
        session_id=session_id,
        status=result.status,
        activity=result.activity,
        current_tool=result.current_tool,
        cwd=cwd,
        started_at=events[0].received_at,
        last_event_at=last_seen,
        event_count=len(events),
        subagents=compute_subagents(events, now, stale_after, session_ended=expired),
        waiting_reason=waiting_reason(events, result.status),
        failed_steps=failures.count,
        main_failed_steps=failures.main_count,
        last_failure_at=failures.last_at,
        last_failure_tool=failures.last_tool,
        last_failure_agent=failures.last_agent_type,
        provider=_latest_str(main_events, "provider"),
        model=_latest_str(main_events, "model"),
        title=_latest_str(main_events, "title"),
        detail=result.detail,
        turn=compute_turn_stats(events),
    )
