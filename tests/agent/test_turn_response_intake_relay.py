"""``reasoning.available`` carries extracted reasoning, never the reply text (#132477).

``normalize_model_response`` relays every assistant response through ``_relay_thinking``. The old
relay stripped reasoning *delimiters* out of the whole reply and forwarded whatever was left, so a
structured-reasoning model answering in plain text (no ``<think>``/``<REASONING_SCRATCHPAD>``
block) had its entire answer re-emitted as ``reasoning.available``. Desktop's ``message-stream.ts``
handles that event with ``appendReasoningDelta(text, replace=true)`` and renders it as the turn's
thinking block — on top of the native reasoning already streamed via ``reasoning.delta`` — so
reply fragments rendered twice (#132477).

The relay must fire only with genuinely extracted reasoning (structured ``reasoning`` /
``reasoning_content`` / ``reasoning_details`` fields or inline think blocks), stay silent when the
response already streamed native or inline reasoning deltas, and keep the subagent ``_thinking``
first-line preview intact.
"""
from types import SimpleNamespace
from typing import Any

from agent.agent_runtime_helpers import extract_reasoning
from agent.turn_response_intake import normalize_model_response


class _Transport:
    def normalize_response(self, response, strip_tool_prefix=False):
        return response


class _Agent:
    """Minimal stand-in exposing exactly what the intake path touches."""

    api_mode = "openai_chat"
    quiet_mode = True
    verbose_logging = False
    log_prefix = ""
    _delegate_depth = 0
    _incomplete_scratchpad_retries = 0
    _native_reasoning_streamed = False

    def __init__(self, delegate_depth: int = 0):
        self._delegate_depth = delegate_depth
        self.calls = []
        # Typed loosely so a test can swap in ``None`` (no callback registered).
        self.tool_progress_callback: Any = lambda *args: self.calls.append(args)
        self._extract_reasoning = lambda msg: extract_reasoning(self, msg)

    def _get_transport(self):
        return _Transport()

    def _vprint(self, *args, **kwargs):
        pass


def _run(agent, *, content, tool_calls=None, reasoning=None, reasoning_content=None):
    message = SimpleNamespace(
        content=content, finish_reason="stop", tool_calls=tool_calls, reasoning=reasoning,
        reasoning_content=reasoning_content, reasoning_details=None,
    )
    normalize_model_response(
        agent, response=message, messages=[], api_messages=[], conversation_history={},
        api_call_count=1, api_duration=0.0, api_start_time=0.0, api_request_id="r1",
        effective_task_id="t1", turn_id="t1",
    )
    return agent.calls


def test_plain_reply_is_not_relayed_as_reasoning():
    """#132477: a reply with no reasoning blocks must emit no ``reasoning.available`` at all."""
    agent = _Agent()
    calls = _run(agent, content="The answer is 42.")
    assert calls == []


def test_inline_thinking_block_is_relayed_without_the_reply():
    """Only the text inside the think block is reasoning; the visible reply is not."""
    agent = _Agent()
    calls = _run(
        agent,
        content="<REASONING_SCRATCHPAD>plan step one</REASONING_SCRATCHPAD>\nThe answer is 42.",
    )
    assert calls == [("reasoning.available", "_thinking", "plan step one", None)]


# ── the subagent lane: activity preview + the explicit subagent.reasoning event ──────────────
# A child's reply first line is an ACTIVITY preview (``_thinking`` → subagent.thinking); its
# provider reasoning is a different lane (``subagent.reasoning``). The two must never swap
# content, and reasoning the child already streamed must not be re-sent at intake.


def test_child_plain_reply_is_an_activity_preview_and_never_reasoning():
    agent = _Agent(delegate_depth=1)
    calls = _run(agent, content="The answer is 42.")
    assert calls == [("_thinking", "The answer is 42.")], "first line only, no reasoning event"


def test_child_without_progress_callback_relays_nothing():
    agent = _Agent(delegate_depth=1)
    agent.tool_progress_callback = None
    assert _run(agent, content="The answer is 42.", reasoning="hidden thought") == []


def test_child_nonstreamed_reasoning_relays_once_on_the_reasoning_lane():
    """A non-streaming provider's reasoning rides ``subagent.reasoning`` as one block (inner
    whitespace kept; only the block's edges are trimmed) — while the reply preview keeps
    its own lane."""
    agent = _Agent(delegate_depth=1)
    calls = _run(agent, content="The verdict: PASS.", reasoning="Check  12.18/2  step by step\n")
    assert calls == [
        ("_thinking", "The verdict: PASS."),
        ("subagent.reasoning", None, "Check  12.18/2  step by step", None),
    ]


def test_child_inline_think_block_relays_as_reasoning_not_the_reply():
    agent = _Agent(delegate_depth=1)
    calls = _run(
        agent,
        content="<REASONING_SCRATCHPAD>plan step one</REASONING_SCRATCHPAD>\nThe answer is 42.",
    )
    assert calls == [
        ("_thinking", "The answer is 42."),
        ("subagent.reasoning", None, "plan step one", None),
    ]


def test_child_streamed_reasoning_is_not_relayed_again_at_intake():
    """Deltas already went out through the child's reasoning_callback; re-sending the whole
    block at intake would duplicate it in every surface."""
    agent = _Agent(delegate_depth=1)
    agent._native_reasoning_streamed = True
    calls = _run(agent, content="The verdict: PASS.", reasoning="already streamed reasoning")
    assert calls == [("_thinking", "The verdict: PASS.")]


def test_inline_reasoning_stream_is_not_relayed_again_at_intake():
    """Inline ``<think>`` chunks go through the child's reasoning callback as they
    stream; intake must not send the extracted block a second time."""
    from run_agent import AIAgent
    from agent.turn_response_intake import _relay_thinking

    streamed, progress = [], []
    content = "<think>inline reasoning</think>\nThe answer is 42."
    agent = AIAgent(
        api_key="test-key", base_url="https://openrouter.ai/api/v1", model="test/model",
        quiet_mode=True, skip_context_files=True, skip_memory=True,
        reasoning_callback=streamed.append,
        tool_progress_callback=lambda *args: progress.append(args),
    )
    agent._delegate_depth = 1
    agent._reset_stream_delivery_tracking()
    for delta in ("<think>", "inline ", "reasoning", "</think>", "\nThe answer is 42."):
        agent._fire_stream_delta(delta)

    assert "".join(streamed) == "inline reasoning"
    assert agent._reasoning_streamed is True
    message = SimpleNamespace(content=content, reasoning=None, reasoning_content=None, reasoning_details=None)
    _relay_thinking(agent, content, message)
    assert progress == [("_thinking", "The answer is 42.")]


def test_child_tool_call_turn_still_relays_its_reasoning():
    """A tool-call-only response (empty content) carries reasoning the preview must still
    deliver — the same contract the top-level lane keeps (#132477 / #124031)."""
    agent = _Agent(delegate_depth=1)
    calls = _run(agent, content="", tool_calls=[{"id": "c1"}], reasoning="which tool to use")
    assert calls == [("subagent.reasoning", None, "which tool to use", None)]
