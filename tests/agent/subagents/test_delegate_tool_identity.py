"""The delegated tool lane: true call identity, redacted arguments and completion events.

A child chat needs tool calls as real chat items: which call (``tool_call_id``), with which
arguments, when it finished and whether it failed — paired start-to-completion, live while
the child runs. The transcript pager owns full outputs, so the relayed completion event
carries the call id, duration and error flag but NEVER the raw result body. Nested
delegation must not fold a grandchild's tool calls into the middle child's identity or
counters (the same identity rule the reasoning/text lanes already follow).
"""

from types import SimpleNamespace

from agent.subagents.progress import _build_child_progress_callback
from agent.subagents.live_log import LiveTranscriptWriter, wrap_progress_callback


class _Parent:
    """Minimal parent with a recording progress callback (the relay's consumer)."""

    _delegate_spinner = None
    _current_task_id = None
    _delegate_depth = 0

    def __init__(self):
        self.events = []

        def record(event_type, tool_name=None, preview=None, args=None, **kwargs):
            self.events.append((event_type, tool_name, preview, args, kwargs))

        self.tool_progress_callback = record

    def _touch_activity(self, _desc):
        return None


def _relay(parent, task_index=0, goal="audit the retry path", subagent_id="sa-0-tools",
           task_count=1, session_ref=None):
    return _build_child_progress_callback(
        task_index, goal, parent, task_count,
        subagent_id=subagent_id, parent_id=None, depth=0, model="glm-test",
        toolsets=["terminal"], session_ref=session_ref or {"session_id": f"child-sess-{task_index}"},
    )


def _tool_events(parent, kind):
    return [(name, args, kwargs) for event, name, _preview, args, kwargs in parent.events
            if event == kind]


# ── the child's own tools: identity, call id, redacted args ──────────────────


def test_tool_start_relays_call_id_and_args_with_child_identity():
    parent = _Parent()
    relay = _relay(parent)
    relay("tool.started", "terminal", "git status", {"command": "git status"}, tool_call_id="call-1")

    [(name, _args, kwargs)] = _tool_events(parent, "subagent.tool")
    assert name == "terminal"
    assert kwargs["tool_call_id"] == "call-1"
    assert kwargs["tool_args"] == {"command": "git status"}
    assert kwargs["subagent_id"] == "sa-0-tools"
    assert kwargs["child_session_id"] == "child-sess-0"
    assert kwargs["tool_count"] == 1


def test_tool_completion_relays_id_duration_error_and_no_result_body():
    parent = _Parent()
    relay = _relay(parent)
    relay("tool.completed", "terminal", None, None, tool_call_id="call-1",
          duration=2.5, is_error=False, result="RAW OUTPUT THAT MUST NOT RELAY\nsecret-line")

    [(name, _args, kwargs)] = _tool_events(parent, "subagent.tool.completed")
    assert name == "terminal"
    assert kwargs["tool_call_id"] == "call-1"
    assert kwargs["duration_seconds"] == 2.5, "the executor's duration rides the wire as duration_seconds"
    assert kwargs["is_error"] is False
    assert "result" not in kwargs, "the raw result body must stay off the progress lane"
    assert "RAW OUTPUT" not in repr(parent.events)


def test_tool_completion_error_flag_survives():
    parent = _Parent()
    relay = _relay(parent)
    relay("tool.completed", "terminal", None, None, tool_call_id="call-x",
          duration=0.0, is_error=True, result="boom")

    [(_name, _args, kwargs)] = _tool_events(parent, "subagent.tool.completed")
    assert kwargs["is_error"] is True
    assert kwargs["duration_seconds"] == 0.0, "a sub-second call still reports its duration"
    assert "result" not in kwargs


def test_parallel_calls_pair_by_call_id_in_order():
    parent = _Parent()
    relay = _relay(parent)
    relay("tool.started", "terminal", "sleep 1", {"command": "sleep 1"}, tool_call_id="call-a")
    relay("tool.started", "read_file", "notes.md", {"path": "notes.md"}, tool_call_id="call-b")
    relay("tool.completed", "read_file", None, None, tool_call_id="call-b", duration=0.2, is_error=False)
    relay("tool.completed", "terminal", None, None, tool_call_id="call-a", duration=1.0, is_error=False)

    starts = _tool_events(parent, "subagent.tool")
    completions = _tool_events(parent, "subagent.tool.completed")
    # Same-name parallel calls stay distinguishable: the id, not the tool name, pairs frames.
    assert [kwargs["tool_call_id"] for _, _, kwargs in starts] == ["call-a", "call-b"]
    assert [kwargs["tool_call_id"] for _, _, kwargs in completions] == ["call-b", "call-a"]
    assert [kwargs["tool_count"] for _, _, kwargs in starts] == [1, 2]


# ── nested delegation: the grandchild's tool events stay the grandchild's ────


def test_nested_tool_events_keep_grandchild_identity_and_middle_counters():
    """A middle child forwards its grandchild's tool events unchanged (identity, call id, args)
    and keeps them out of its own tool counter; its live log shows only its own tools."""
    root = _Parent()
    middle = _relay(root, subagent_id="sa-middle", session_ref={"session_id": "middle-session"})
    writer = LiveTranscriptWriter("deleg_nested_tools", 0, "middle task")
    middle_callback = wrap_progress_callback(middle, writer, subagent_id="sa-middle")

    middle_agent = SimpleNamespace(_delegate_spinner=None, tool_progress_callback=middle_callback)
    grandchild = _build_child_progress_callback(
        0, "grandchild task", middle_agent, 1, subagent_id="sa-grandchild",
        parent_id="sa-middle", depth=1, model="glm-test", toolsets=["terminal"],
        session_ref={"session_id": "grandchild-session", "delegation_id": "deleg-grandchild"},
    )

    grandchild("tool.started", "read_file", "a.py", {"path": "a.py"}, tool_call_id="gc-1")
    grandchild("tool.completed", "read_file", None, None, tool_call_id="gc-1",
               duration=0.4, is_error=False, result="file body")
    # The middle child's OWN tool must still count from one — the grandchild's call didn't.
    middle_callback("tool.started", "terminal", "ls", {"command": "ls"}, tool_call_id="mid-1")
    middle_callback("tool.completed", "terminal", None, None, tool_call_id="mid-1",
                    duration=0.1, is_error=False, result="listing")
    middle_callback._flush()

    gc_start = [e for e in root.events if e[0] == "subagent.tool" and e[4].get("subagent_id") == "sa-grandchild"]
    gc_done = [e for e in root.events if e[0] == "subagent.tool.completed" and e[4].get("subagent_id") == "sa-grandchild"]
    assert [e[4]["tool_call_id"] for e in gc_start] == ["gc-1"]
    assert gc_start[0][4]["tool_args"] == {"path": "a.py"}
    assert gc_start[0][4]["child_session_id"] == "grandchild-session"
    assert [e[4]["tool_call_id"] for e in gc_done] == ["gc-1"]
    assert gc_done[0][4]["duration_seconds"] == 0.4
    assert all("result" not in e[4] for e in gc_done)

    mid_start = [e for e in root.events if e[0] == "subagent.tool" and e[4].get("subagent_id") == "sa-middle"]
    assert [e[4]["tool_count"] for e in mid_start] == [1], "grandchild tools must not inflate the middle child's counter"

    body = writer.path.read_text(encoding="utf-8")
    assert "terminal" in body, "the middle child's own tool stays in its log"
    assert "read_file" not in body, "the grandchild's tool must not land in the middle child's log"


def test_nested_tool_events_flow_was_previously_dropped_now_relayed_at_any_depth():
    """A grandchild relay emits the external strings; every ancestor relay must recognize and
    re-relay them (three levels: great-grandchild events pass two middle relays)."""
    root = _Parent()
    middle = _relay(root, subagent_id="sa-middle", session_ref={"session_id": "middle-session"})
    middle_agent = SimpleNamespace(_delegate_spinner=None, tool_progress_callback=middle)
    inner = _build_child_progress_callback(
        0, "inner task", middle_agent, 1, subagent_id="sa-inner",
        parent_id="sa-middle", depth=1, model="glm-test", toolsets=None,
        session_ref={"session_id": "inner-session"},
    )
    inner_agent = SimpleNamespace(_delegate_spinner=None, tool_progress_callback=inner)
    leaf = _build_child_progress_callback(
        0, "leaf task", inner_agent, 1, subagent_id="sa-leaf",
        parent_id="sa-inner", depth=2, model="glm-test", toolsets=None,
        session_ref={"session_id": "leaf-session"},
    )

    leaf("tool.started", "search_files", "*.py", {"pattern": "*.py"}, tool_call_id="leaf-1")
    leaf("tool.completed", "search_files", None, None, tool_call_id="leaf-1",
         duration=0.3, is_error=True, result="no match")

    kinds = [(event, kwargs.get("subagent_id"), kwargs.get("tool_call_id"))
             for event, _n, _p, _a, kwargs in root.events]
    assert kinds == [
        ("subagent.tool", "sa-leaf", "leaf-1"),
        ("subagent.tool.completed", "sa-leaf", "leaf-1"),
    ], "a descendant's tool identity must survive every ancestor relay"
    done = root.events[-1][4]
    assert done["is_error"] is True and "result" not in done
