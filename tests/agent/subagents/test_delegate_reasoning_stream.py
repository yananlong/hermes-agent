"""Delegated children stream their provider reasoning to the parent (subagent.reasoning).

The structured ACP adapter (the mistral-vibe-acp provider plugin) surfaces reasoning as
``choices[0].delta.reasoning_content`` chunks — the same OpenAI-compat shape DeepSeek-style
providers use — and a child agent used to drop every one of them: children ran with
``relay_text`` but no ``reasoning_callback``, so a GLM child sat silent for the whole model
call (37s until its first visible tool in the live probe) and only the first-line reply
preview arrived at completion, mislabelled as thinking.

These tests pin the complete event path:
- the child's ``reasoning_callback`` is wired to the run-time progress chain (``_run_single_child``),
  so deltas ride the SAME wrapped callback as the reply stream (live-log tee included);
- the relay forwards them verbatim (whitespace kept), in order, with the child's identity kwargs;
- two children never mix;
- an ACP-structured reasoning stream reaches the parent BEFORE the reply/tool events
  (progressive delivery), and the answer text never masquerades as reasoning;
- a child with no relay keeps ``reasoning_callback`` unset (zero behavior change);
- a response that already streamed reasoning is not re-sent (no duplicate final block).
"""

from types import SimpleNamespace
from unittest.mock import MagicMock, patch

from agent.subagents.progress import _build_child_progress_callback
from agent.subagents.spawn import _run_single_child
from agent.subagents.live_log import LiveTranscriptWriter, wrap_progress_callback


class _Parent:
    """Minimal parent with a recording progress callback (the relay's consumer)."""

    _delegate_spinner = None
    _current_task_id = None
    _delegate_depth = 0

    def __init__(self):
        self.events = []

        def record(event_type, tool_name=None, preview=None, args=None, **kwargs):
            self.events.append((event_type, tool_name, preview, kwargs))

        self.tool_progress_callback = record

    def _touch_activity(self, _desc):
        return None


def _relay(parent, task_index=0, goal="verify the latency claim", subagent_id="sa-0-reasoning",
           task_count=1, session_ref=None):
    return _build_child_progress_callback(
        task_index, goal, parent, task_count,
        subagent_id=subagent_id, parent_id=None, depth=0, model="glm-test",
        toolsets=["terminal"], session_ref=session_ref or {"session_id": f"child-sess-{task_index}"},
    )


def _reasoning_events(parent):
    return [(name, preview, kwargs) for event, name, preview, kwargs in parent.events
            if event == "subagent.reasoning"]


# ── the relay: verbatim deltas, order, identity ─────────────────────────────


def test_relay_forwards_reasoning_deltas_verbatim_and_in_order():
    parent = _Parent()
    relay = _relay(parent)
    relay("subagent.reasoning", None, "Check 12.18/2 ", None)
    relay("subagent.reasoning", None, "= 6.09 ✓\n", None)
    relay("subagent.reasoning", None, "Now the per-call delta.", None)

    events = _reasoning_events(parent)
    assert [preview for _, preview, _ in events] == [
        "Check 12.18/2 ", "= 6.09 ✓\n", "Now the per-call delta.",
    ], "deltas must arrive verbatim (spaces and newlines kept) and in stream order"
    for _, _, kwargs in events:
        assert kwargs["subagent_id"] == "sa-0-reasoning"
        assert kwargs["child_session_id"] == "child-sess-0"
        assert kwargs["model"] == "glm-test"


def test_relay_reasoning_carries_no_tool_name_and_no_activity_preview_lane():
    """Reasoning keeps its own lane: the activity preview (``_thinking``) and the reply
    (``subagent.text``) still relay under their own event types."""
    parent = _Parent()
    relay = _relay(parent)
    relay("subagent.reasoning", None, "a thought", None)
    relay("_thinking", "Working on it")
    relay("subagent.text", preview="The answer.")

    kinds = [event for event, *_ in parent.events]
    assert kinds == ["subagent.reasoning", "subagent.thinking", "subagent.text"]


def test_two_childrens_reasoning_never_mixes():
    parent = _Parent()
    relay_a = _relay(parent, task_index=0, subagent_id="sa-0-a",
                     session_ref={"session_id": "child-sess-a"})
    relay_b = _relay(parent, task_index=1, subagent_id="sa-1-b",
                     session_ref={"session_id": "child-sess-b"})
    relay_a("subagent.reasoning", None, "child a step 1", None)
    relay_b("subagent.reasoning", None, "child b step 1", None)
    relay_a("subagent.reasoning", None, "child a step 2", None)

    events = _reasoning_events(parent)
    assert [(kwargs["subagent_id"], preview) for _, preview, kwargs in events] == [
        ("sa-0-a", "child a step 1"), ("sa-1-b", "child b step 1"), ("sa-0-a", "child a step 2"),
    ]
    assert [kwargs["child_session_id"] for _, _, kwargs in events] == [
        "child-sess-a", "child-sess-b", "child-sess-a",
    ]


def test_nested_streams_keep_grandchild_identity_and_stay_out_of_middle_log():
    """A middle child relays the grandchild's streams upward without re-stamping them
    as its own, and its live log contains only the middle child's streams."""
    root = _Parent()
    middle = _relay(root, subagent_id="sa-middle",
                    session_ref={"session_id": "middle-session"})
    writer = LiveTranscriptWriter("deleg_nested_identity", 0, "middle task")
    middle_callback = wrap_progress_callback(middle, writer, subagent_id="sa-middle")

    middle_callback("subagent.reasoning", None, "middle thought", None,
                    subagent_id="sa-middle", child_session_id="middle-session")
    middle_callback("subagent.text", preview="middle reply",
                    subagent_id="sa-middle", child_session_id="middle-session")

    middle_agent = SimpleNamespace(_delegate_spinner=None, tool_progress_callback=middle_callback)
    grandchild = _build_child_progress_callback(
        0, "grandchild task", middle_agent, 1, subagent_id="sa-grandchild",
        parent_id="sa-middle", depth=1, model="glm-test", toolsets=["terminal"],
        session_ref={"session_id": "grandchild-session", "delegation_id": "deleg-grandchild"},
    )
    grandchild("subagent.reasoning", None, "grandchild thought", None)
    grandchild("subagent.text", preview="grandchild reply")
    middle_callback._flush()

    assert [(event, preview, kwargs.get("subagent_id"), kwargs.get("child_session_id"))
            for event, _name, preview, kwargs in root.events] == [
        ("subagent.reasoning", "middle thought", "sa-middle", "middle-session"),
        ("subagent.text", "middle reply", "sa-middle", "middle-session"),
        ("subagent.reasoning", "grandchild thought", "sa-grandchild", "grandchild-session"),
        ("subagent.text", "grandchild reply", "sa-grandchild", "grandchild-session"),
    ]
    body = writer.path.read_text(encoding="utf-8")
    assert "middle thought" in body
    assert "middle reply" in body
    assert "grandchild thought" not in body
    assert "grandchild reply" not in body


def test_legacy_reasoning_available_maps_to_the_reasoning_lane():
    """Any reasoning.available a child still emits is REAL reasoning: it must relay as
    subagent.reasoning, not as the subagent.thinking activity preview."""
    parent = _Parent()
    relay = _relay(parent)
    relay("reasoning.available", "_thinking", "whole-block reasoning from a non-streaming producer", None)
    assert _reasoning_events(parent)[0][1] == "whole-block reasoning from a non-streaming producer"
    assert not any(event == "subagent.thinking" for event, *_ in parent.events)


# ── the wiring: _run_single_child installs the callback on the run-time chain ─


class _ReasoningStubChild:
    """Child double whose run fires provider reasoning deltas, a tool event and the reply."""

    tool_progress_callback = None
    _delegate_saved_tool_names = []
    _credential_pool = None
    _subagent_id = None  # skip the registry
    _delegate_depth = 1
    _parent_subagent_id = None
    _delegate_output_schema = None
    model = "glm-test"
    session_prompt_tokens = 0
    session_completion_tokens = 0
    session_estimated_cost_usd = 0.0
    session_reasoning_tokens = 0

    def __init__(self):
        self.fired = []
        self.reasoning_callback = None

    def get_activity_summary(self):
        return {"api_call_count": 1, "max_iterations": 5, "current_tool": None}

    def run_conversation(self, user_message, task_id=None, **_kwargs):
        # The provider reasoning stream arrives FIRST (the model thinks before it writes);
        # the reply and the completion follow — the parent must see them in that order.
        for delta in ("Divide 12.18 by 2 ", "to get 6.09.\n"):
            if self.reasoning_callback is not None:
                self.reasoning_callback(delta)
        self.fired.append(("reply", "Per-call: 6.09s."))
        return {"final_response": "Per-call: 6.09s.", "completed": True, "api_calls": 1, "messages": []}

    def close(self):
        return None


def test_run_single_child_wires_reasoning_through_the_relay():
    parent = _Parent()
    child = _ReasoningStubChild()
    child.tool_progress_callback = _relay(parent, subagent_id="sa-0-wired",
                                          session_ref={"session_id": "child-sess-wired"})

    entry = _run_single_child(0, "verify the latency claim", child, parent)

    assert entry["status"] == "completed"
    events = [(event, preview) for event, _name, preview, _kw in parent.events]
    # Reasoning deltas arrive before the completion — progressive delivery, not an
    # end-of-run dump — and they are the child's reasoning, never its answer.
    reasoning = [(event, preview) for event, preview in events if event == "subagent.reasoning"]
    assert reasoning == [("subagent.reasoning", "Divide 12.18 by 2 "),
                         ("subagent.reasoning", "to get 6.09.\n")]
    completion = next(preview for event, preview in events if event == "subagent.complete")
    assert events.index(reasoning[-1]) < events.index(("subagent.complete", completion))
    assert "Per-call: 6.09s." not in [preview for _event, preview in reasoning]
    # The child kept the callback for the whole run (the schema-retry turn reuses it too).
    assert child.fired == [("reply", "Per-call: 6.09s.")]


def test_child_without_a_relay_gets_no_reasoning_callback():
    """No parent display → no relay → the child must run exactly as before."""
    child = _ReasoningStubChild()
    parent = SimpleNamespace(_touch_activity=lambda _desc: None)

    _run_single_child(0, "quiet task", child, parent)

    assert child.reasoning_callback is None
    assert child.fired == [("reply", "Per-call: 6.09s.")]


# ── an ACP-structured reasoning stream through a real agent ─────────────────


def _acp_reasoning_chunk(text):
    """One streamed reasoning chunk in the structured ACP adapter's LiveStream wire shape
    (mistral-vibe-acp live_stream.py::_reasoning_chunk: choices[0].delta.reasoning_content)."""
    from types import SimpleNamespace as NS
    return NS(model="glm-4.7", usage=None,
              choices=[NS(index=0, delta=NS(reasoning_content=text), finish_reason=None)])


def _acp_content_chunk(text):
    from types import SimpleNamespace as NS
    return NS(model="glm-4.7", usage=None,
              choices=[NS(index=0, delta=NS(content=text), finish_reason=None)])


@patch("run_agent.AIAgent._close_request_openai_client")
@patch("run_agent.AIAgent._create_request_openai_client")
def test_acp_structured_reasoning_stream_reaches_the_child_callback(mock_create, mock_close):
    """A GLM child on the structured ACP route: reasoning_content chunks fire the child's
    reasoning_callback in order and verbatim, BEFORE any reply text — the deltas the relay
    forwards on as subagent.reasoning. A tool/final answer only follows afterwards."""
    from run_agent import AIAgent

    chunks = [
        _acp_reasoning_chunk("Recheck the arithmetic "),
        _acp_reasoning_chunk("step by step.\n"),
        _acp_content_chunk("The verdict: PASS."),
        SimpleNamespace(model="glm-4.7", usage=None,
                        choices=[SimpleNamespace(index=0, delta=SimpleNamespace(
                            content=None, reasoning_content=None, reasoning=None, tool_calls=None),
                            finish_reason="stop")]),
    ]
    mock_client = MagicMock()
    mock_client.chat.completions.create.return_value = iter(chunks)
    mock_create.return_value = mock_client

    reasoning_deltas, reply_deltas = [], []
    agent = AIAgent(
        api_key="test-key",
        base_url="https://openrouter.ai/api/v1",
        model="glm-4.7",
        quiet_mode=True,
        skip_context_files=True,
        skip_memory=True,
        stream_delta_callback=lambda t: reply_deltas.append(t),
        reasoning_callback=lambda t: reasoning_deltas.append(t),
    )
    agent.api_mode = "chat_completions"
    agent._interrupt_requested = False

    response = agent._interruptible_streaming_api_call({})

    assert reasoning_deltas == ["Recheck the arithmetic ", "step by step.\n"]
    assert reply_deltas == ["The verdict: PASS."]
    assert response.choices[0].message.reasoning_content == "Recheck the arithmetic step by step.\n"
    # The stream flagged native reasoning: the intake fallback must NOT re-send the block.
    assert agent._native_reasoning_streamed is True


# ── a withdrawal in the child: the relay is append-only, so it must fail closed ──────────


def test_child_reasoning_withdrawal_fails_closed_before_the_restated_deltas():
    """The parent's child-watch mirror receives ``subagent.reasoning`` events and cannot
    retract them, so a provider resetting the child's reasoning stream must stop the child
    with the clear error instead of letting the retried reasoning pile up beside it."""
    import pytest

    from agent.errors import StreamResetError
    from agent.subagents.child_run import _ChildRun
    from run_agent import AIAgent

    parent = _Parent()
    run = _ChildRun.__new__(_ChildRun)
    run.child_progress_cb = _relay(
        parent, subagent_id="sa-0-reset", session_ref={"session_id": "child-sess-reset"})
    agent = AIAgent(
        api_key="test-key", base_url="http://127.0.0.1:1/v1", model="glm-test", provider="custom",
        quiet_mode=True, skip_context_files=True, skip_memory=True,
        enabled_toolsets=[], max_iterations=1,
    )
    agent.reasoning_callback = run.relay_reasoning

    agent._fire_reasoning_delta("withdrawn thought ")
    with pytest.raises(StreamResetError, match="cannot withdraw reasoning"):
        agent._fire_stream_reset(message_id="message-1", scopes=("reasoning",))
    agent._fire_reasoning_delta("restated thought")

    assert [preview for _name, preview, _kw in _reasoning_events(parent)] == ["withdrawn thought "]
