"""Tests for the gateway's child-session live mirror.

A delegated child runs synchronously inside the parent's turn; its activity
reaches the gateway only as relayed ``subagent.*`` events on the PARENT sid
(tagged with ``child_session_id``). When a UI resumes the child's own session
(desktop open-in-new-window), ``_mirror_subagent_to_child`` translates those
relayed events into native stream events on the CHILD's live sid so the window
shows a real midstream turn instead of sitting silent until persistence.
"""

from __future__ import annotations

from unittest.mock import MagicMock, patch

import pytest


@pytest.fixture()
def server():
    # Mocks are scoped to the initial import only (see
    # tests/tui_gateway/test_protocol.py for the rationale).
    with patch.dict(
        "sys.modules",
        {
            "hermes_constants": MagicMock(
                get_hermes_home=MagicMock(return_value="/tmp/hermes_test_child_mirror")
            ),
            "hermes_cli.env_loader": MagicMock(),
            "hermes_cli.banner": MagicMock(),
            "hermes_state": MagicMock(),
        },
    ):
        import importlib

        mod = importlib.import_module("tui_gateway.server")

    yield mod
    mod._sessions.clear()
    __import__("tui_gateway.server_requests", fromlist=["x"]).reset_for_tests()
    mod._child_mirrors.clear()
    mod._active_child_runs.clear()


@pytest.fixture()
def emits(server, monkeypatch):
    captured: list = []
    monkeypatch.setattr(
        server,
        "_emit",
        lambda event, sid, payload=None: captured.append((event, sid, payload)),
    )
    monkeypatch.setattr(server, "_tool_progress_enabled", lambda sid: True)
    return captured


def _relay(server, event_type, **payload):
    """Drive _on_tool_progress the way the delegate relay does; the parent record
    exists like any live turn's does (launch profile: no profile_home)."""
    server._sessions.setdefault("parent-sid", {"session_key": "parent"})
    server._on_tool_progress(
        "parent-sid",
        event_type,
        payload.pop("tool_name", None),
        payload.pop("preview", None),
        None,
        goal="research X",
        task_count=1,
        task_index=0,
        **payload,
    )


def test_no_live_child_session_no_mirror(server, emits):
    _relay(server, "subagent.tool", tool_name="terminal", child_session_id="child-1")

    # Only the parent-sid relay event — nothing mirrored, no state retained.
    assert [(e, s) for e, s, _ in emits] == [("subagent.tool", "parent-sid")]
    assert server._child_mirrors == {}


def test_live_child_session_gets_native_stream(server, emits):
    # A window resumed the child session: live sid differs from the stored key.
    server._sessions["parent-sid"] = {"session_key": "parent", "show_reasoning": True}
    server._sessions["live-1"] = {"session_key": "child-1", "agent": None, "show_reasoning": True}

    _relay(server, "subagent.tool", tool_name="terminal", preview="ls", child_session_id="child-1")
    _relay(server, "subagent.thinking", preview="hmm", child_session_id="child-1")
    _relay(server, "subagent.reasoning", preview="real chain ", child_session_id="child-1")
    _relay(server, "subagent.reasoning", preview="of thought", child_session_id="child-1")
    _relay(server, "subagent.tool", tool_name="read_file", child_session_id="child-1")
    _relay(
        server,
        "subagent.complete",
        child_session_id="child-1",
        status="completed",
        summary="done deal",
    )

    child = [(e, p) for e, s, p in emits if s == "live-1"]

    # Synthetic turn: start → tool → activity status (NOT reasoning) → reasoning deltas →
    # tool rotation → close + summary.
    assert [e for e, _ in child] == [
        "message.start",
        "tool.start",
        "thinking.delta",
        "reasoning.delta",
        "reasoning.delta",
        "tool.complete",
        "tool.start",
        "tool.complete",
        "message.complete",
    ]
    first_tool = child[1][1]
    assert first_tool["name"] == "terminal"
    assert first_tool["tool_id"].startswith("submirror:child-1:")
    # subagent.thinking is the activity preview: the status line, never the reasoning pane.
    assert child[2][1] == {"text": "hmm"}
    # subagent.reasoning mirrors verbatim, in order, one frame per delta.
    assert [p for _, p in child[3:5]] == [{"text": "real chain "}, {"text": "of thought"}]
    # The rotated-out tool closes with the same id it opened with.
    assert child[5][1]["tool_id"] == first_tool["tool_id"]
    assert child[8][1] == {"text": "done deal", "status": "complete"}

    # The parent keeps its own lifecycle and reasoning events alongside the child mirror.
    assert [e for e, s, _ in emits if s == "parent-sid"] == [
        "subagent.tool",
        "subagent.thinking",
        "subagent.reasoning",
        "subagent.reasoning",
        "subagent.tool",
        "subagent.complete",
    ]


def test_tool_lifecycle_keeps_call_identity_and_redacted_args(server, emits):
    server._sessions["parent-sid"] = {"session_key": "parent", "show_reasoning": False}
    server._sessions["live-1"] = {"session_key": "child-1", "agent": None, "show_reasoning": True}
    args = {"command": "printf safe", "token": "[redacted]"}
    server._on_tool_progress(
        "parent-sid", "subagent.tool", "terminal", "printf safe", args,
        child_session_id="child-1", subagent_id="child-id", tool_call_id="call-7",
    )
    server._on_tool_progress(
        "parent-sid", "subagent.tool.completed", "terminal", None, None,
        child_session_id="child-1", subagent_id="child-id", tool_call_id="call-7",
        duration_seconds=1.25, is_error=False,
    )

    parent = [(e, p) for e, sid, p in emits if sid == "parent-sid"]
    assert parent == [
        ("subagent.tool", {
            "goal": "", "task_count": 1, "task_index": 0, "subagent_id": "child-id",
            "child_session_id": "child-1", "tool_name": "terminal", "tool_call_id": "call-7",
            "tool_args": args, "text": "printf safe", "tool_preview": "printf safe",
        }),
        ("subagent.tool.completed", {
            "goal": "", "task_count": 1, "task_index": 0, "subagent_id": "child-id",
            "child_session_id": "child-1", "tool_name": "terminal", "tool_call_id": "call-7",
            "duration_seconds": 1.25, "is_error": False,
        }),
    ]
    child = [(e, p) for e, sid, p in emits if sid == "live-1"]
    assert child[1] == ("tool.start", {"name": "terminal", "tool_id": "call-7", "args": args,
                                         "preview": "printf safe"})
    assert child[2] == ("tool.complete", {"name": "terminal", "tool_id": "call-7", "args": args,
                                           "preview": "printf safe", "duration_s": 1.25})
    # A completed tool clears its call entry but keeps the child turn open.
    assert server._child_mirrors[(None, "child-1")]["open_tools"] == {}


def test_completed_child_http_summary_is_not_a_desktop_failure(server, emits):
    """A successful child watch turn must carry the gateway completion verdict.

    Desktop's status-less legacy fallback otherwise mistakes this ordinary
    summary for an HTTP provider failure and hides the child's answer.
    """
    server._sessions["live-1"] = {"session_key": "child-1", "agent": None}

    _relay(
        server,
        "subagent.complete",
        child_session_id="child-1",
        status="completed",
        summary="HTTP 200 OK",
    )

    assert [(e, p) for e, s, p in emits if s == "live-1"] == [
        ("message.start", None),
        ("message.complete", {"text": "HTTP 200 OK", "status": "complete"}),
    ]


@pytest.mark.parametrize("status", ["failed", "error", "interrupted", "timeout", None])
def test_child_that_did_not_complete_carries_no_completion_verdict(server, emits, status):
    """Only a completed child is reported complete. Any other outcome keeps the status-less
    frame, so the desktop still reads an error summary as a failure."""
    server._sessions["live-1"] = {"session_key": "child-1", "agent": None}
    outcome = {} if status is None else {"status": status}

    _relay(server, "subagent.complete", child_session_id="child-1", summary="HTTP 500 upstream", **outcome)

    assert [(e, p) for e, s, p in emits if s == "live-1"] == [
        ("message.start", None),
        ("message.complete", {"text": "HTTP 500 upstream"}),
    ]


def test_window_closed_midrun_drops_state_then_fresh_turn_on_reopen(server, emits):
    server._sessions["live-1"] = {"session_key": "child-1", "agent": None}
    _relay(server, "subagent.tool", tool_name="terminal", child_session_id="child-1")
    assert (None, "child-1") in server._child_mirrors

    # Window closes → live session gone → state dropped on the next event.
    server._sessions.clear()
    _relay(server, "subagent.tool", tool_name="read_file", child_session_id="child-1")
    assert server._child_mirrors == {}

    # Reopen under a new live sid → a fresh synthetic turn starts.
    emits.clear()
    server._sessions["live-2"] = {"session_key": "child-1", "agent": None}
    _relay(server, "subagent.tool", tool_name="web_search", child_session_id="child-1")
    assert [(e, s) for e, s, _ in emits if s == "live-2"] == [
        ("message.start", "live-2"),
        ("tool.start", "live-2"),
    ]


def test_upgraded_child_session_not_mirrored(server, emits):
    """A watch window upgraded to a full session (agent built) owns a real
    native stream — mirroring on top would interleave two turns on one sid."""
    server._sessions["live-1"] = {"session_key": "child-1", "agent": object()}

    _relay(server, "subagent.tool", tool_name="terminal", child_session_id="child-1")

    assert [(e, s) for e, s, _ in emits] == [("subagent.tool", "parent-sid")]
    assert server._child_mirrors == {}
    # Liveness registry still updates — it serves resume, not the mirror.
    assert (None, "child-1") in server._active_child_runs


def test_stale_child_run_not_reported_active(server, emits):
    """A leaked registry entry (lost completion event) must age out instead of
    pinning running=true on every future lazy resume of that child."""
    server._active_child_runs[(None, "child-1")] = 0.0  # epoch — ancient

    assert server._child_run_active("child-1", None) is False

    _relay(server, "subagent.tool", tool_name="terminal", child_session_id="child-1")
    assert server._child_run_active("child-1", None) is True


def test_prompt_submit_rejected_while_child_run_active(server, emits):
    """Typing into a watch window mid-run must not build a second agent racing
    the in-flight child on the same stored session — busy error instead."""
    import threading

    server._sessions["live-1"] = {
        "agent": None,
        "history_lock": threading.Lock(),
        "lazy": True,
        "running": False,
        "session_key": "child-1",
    }
    _relay(server, "subagent.tool", tool_name="terminal", child_session_id="child-1")

    result = server._methods["prompt.submit"]("rid-1", {"session_id": "live-1", "text": "hi"})
    assert result["error"]["code"] == 4009

    # Run completes → the same submit upgrades into a real conversation
    # (passes the guard; fails later only because this test stubs no agent).
    _relay(server, "subagent.complete", child_session_id="child-1", status="completed", summary="ok")
    assert server._child_run_active("child-1", None) is False


def test_active_child_runs_registry_tracks_liveness(server, emits):
    """Every relayed event marks the child as in flight (even with no window
    open), and completion clears it — lazy watch resumes read this registry to
    report running=true while the child is silent inside a long tool call."""
    _relay(server, "subagent.start", preview="go", child_session_id="child-1")
    assert (None, "child-1") in server._active_child_runs

    _relay(server, "subagent.tool", tool_name="terminal", child_session_id="child-1")
    assert (None, "child-1") in server._active_child_runs

    _relay(server, "subagent.complete", child_session_id="child-1", status="completed", summary="ok")
    assert (None, "child-1") not in server._active_child_runs


def test_start_mirrors_as_immediate_header_line(server, emits):
    server._sessions["live-1"] = {"session_key": "child-1", "agent": None}

    # subagent.start emits a one-time header (the goal) so a freshly opened
    # window shows context immediately. subagent.progress (batched tool-name
    # rollups) no longer pollutes the message body — tools mirror natively via
    # tool.start and the reply streams via subagent.text.
    _relay(server, "subagent.start", preview="starting child branch", child_session_id="child-1")
    _relay(server, "subagent.progress", preview="step 1/3", child_session_id="child-1")

    child = [(e, p) for e, s, p in emits if s == "live-1"]
    assert child == [
        ("message.start", None),
        ("message.delta", {"text": "starting child branch\n"}),
    ]


def test_text_mirrors_as_message_delta(server, emits):
    """The child's streamed reply (subagent.text) becomes a native
    message.delta on the live child sid — the watch window streams it as the
    agent 'talking', the piece that was previously missing entirely."""
    server._sessions["live-1"] = {"session_key": "child-1", "agent": None}

    _relay(server, "subagent.text", preview="Here is ", child_session_id="child-1")
    _relay(server, "subagent.text", preview="the answer.", child_session_id="child-1")

    child = [(e, p) for e, s, p in emits if s == "live-1"]
    assert child == [
        ("message.start", None),
        ("message.delta", {"text": "Here is "}),
        ("message.delta", {"text": "the answer."}),
    ]
    parent = [(e, p) for e, sid, p in emits if sid == "parent-sid"]
    assert [event for event, _ in parent] == ["subagent.text", "subagent.text"]
    assert [payload["text"] for _, payload in parent] == ["Here is ", "the answer."]


def test_reasoning_mirror_keeps_spaces_and_order_and_gates_per_child_session(server, emits):
    """subagent.reasoning is the child's REAL provider reasoning: one verbatim reasoning.delta
    per event (spaces and newlines kept, arrival order kept). The parent panel follows its own
    display gate while each watch window follows that child's independent display gate."""
    server._sessions["parent-sid"] = {"session_key": "parent", "show_reasoning": True}
    server._sessions["live-1"] = {"session_key": "child-1", "agent": None, "show_reasoning": False}
    server._sessions["live-2"] = {"session_key": "child-2", "agent": None, "show_reasoning": True}

    _relay(server, "subagent.reasoning", preview="Check 12.18/2 ", child_session_id="child-1")
    _relay(server, "subagent.reasoning", preview="Check 12.18/2 ", child_session_id="child-2")
    _relay(server, "subagent.reasoning", preview="= 6.09 ✓\n", child_session_id="child-2")

    hidden = [(e, p) for e, s, p in emits if s == "live-1"]
    assert hidden == [("message.start", None)], "a reasoning-hidden window gets no reasoning frames"
    visible = [(e, p) for e, s, p in emits if s == "live-2"]
    assert visible == [
        ("message.start", None),
        ("reasoning.delta", {"text": "Check 12.18/2 "}),
        ("reasoning.delta", {"text": "= 6.09 ✓\n"}),
    ], "verbatim deltas, whitespace kept, in order"
    parent = [(e, p) for e, s, p in emits if s == "parent-sid"]
    assert [e for e, _ in parent] == ["subagent.reasoning"] * 3
    assert [p["text"] for _, p in parent] == ["Check 12.18/2 ", "Check 12.18/2 ", "= 6.09 ✓\n"]
    assert [p["child_session_id"] for _, p in parent] == ["child-1", "child-2", "child-2"]


def test_reasoning_mirror_routes_only_to_the_child_in_the_parent_profile(server, emits):
    """A parent that hides reasoning can still have a visible child watch; a matching child key
    in another profile never receives the mirror."""
    server._sessions["parent-sid"] = {
        "session_key": "parent", "profile_home": "/profiles/a", "show_reasoning": False,
    }
    server._sessions["live-a"] = {
        "session_key": "same-child-key", "profile_home": "/profiles/a", "agent": None,
        "show_reasoning": True,
    }
    server._sessions["live-b"] = {
        "session_key": "same-child-key", "profile_home": "/profiles/b", "agent": None,
        "show_reasoning": True,
    }

    _relay(server, "subagent.reasoning", preview="profile a thought ", child_session_id="same-child-key")

    assert [(event, payload) for event, sid, payload in emits if sid == "parent-sid"] == []
    assert [(event, payload) for event, sid, payload in emits if sid == "live-a"] == [
        ("message.start", None), ("reasoning.delta", {"text": "profile a thought "}),
    ]
    assert not any(sid == "live-b" for _, sid, _ in emits)


def test_reasoning_mirror_never_labels_the_activity_preview_as_reasoning(server, emits):
    """The old mirror mapped subagent.thinking (the child's reply-first-line activity
    preview) to reasoning.delta — dressing the visible answer up as internal reasoning and
    duplicating the reply that subagent.text already streams. It must land on the status
    line instead, whatever the reasoning setting."""
    for show in (True, False):
        emits.clear()
        server._sessions.clear()
        server._child_mirrors.clear()
        server._active_child_runs.clear()
        server._sessions["parent-sid"] = {"session_key": "parent"}
        server._sessions["live-1"] = {"session_key": "child-1", "agent": None,
                                       "show_reasoning": show}
        _relay(server, "subagent.thinking", preview="Step 1 — Arithmetic: PASS.",
               child_session_id="child-1")
        _relay(server, "subagent.text", preview="Step 1 — Arithmetic: PASS.", child_session_id="child-1")

        child = [(e, p) for e, s, p in emits if s == "live-1"]
        assert [e for e, _ in child] == ["message.start", "thinking.delta", "message.delta"]
        assert not any(e == "reasoning.delta" for e, _ in child), (
            "the activity preview must never render as reasoning"
        )


