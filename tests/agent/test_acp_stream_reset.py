"""Provider-neutral ACP stream withdrawal: the ``_hermes/v1/stream_reset`` contract.

The structured ACP provider may withdraw a provisional attempt and restate it. These tests
pin the core half without any model or child process: the ACP notification resets the session
sinks, the OpenAI-shaped reset chunk resets every core consumer, and consumers that already
emitted something they cannot withdraw (a tool call, an un-resettable display) fail closed.
"""

from __future__ import annotations

from types import SimpleNamespace

import pytest

from agent import chat_completion_helpers as helpers
from agent.acp_client import ACPClient
from agent.acp_openai_bridge import (
    STREAM_RESET_NAME,
    build_stream_reset_chunk,
    stream_reset_from_delta,
    validate_stream_reset,
)
from agent.auxiliary_client import _ChatStreamAccumulator
from agent.chat_completion_helpers_relay import RelayChatAccumulator
from agent.errors import StreamResetError


def _reset_message(*, session_id: str = "session-1", message_id: str = "message-1", scopes=None):
    params = {"sessionId": session_id, "messageId": message_id}
    if scopes is not None:
        params["scopes"] = scopes
    return {"jsonrpc": "2.0", "method": STREAM_RESET_NAME, "params": params}


class _ResetSink(list):
    def __init__(self, values):
        super().__init__(values)
        self.calls: list[tuple[tuple[str, ...], str]] = []

    def reset(self, scopes, *, message_id=""):
        self.calls.append((tuple(scopes), message_id))
        self.clear()


class _PlainSink:
    """Not a list and exposes no reset: cannot withdraw by construction."""


def test_acp_reset_clears_plain_accumulators():
    client = ACPClient(acp_command="unused")
    text, reasoning = ["The answer is "], ["reasoning-1"]
    handled = client._handle_server_message(
        _reset_message(), process=SimpleNamespace(stdin=None), cwd=".",
        text_parts=text, reasoning_parts=reasoning,
    )
    assert handled is True
    assert text == [] and reasoning == []


def test_acp_reset_notifies_a_capable_sink_once_per_kind():
    client = ACPClient(acp_command="unused")
    text, reasoning = _ResetSink(["t"]), _ResetSink(["r"])
    client._handle_server_message(
        _reset_message(scopes=["text", "reasoning"]), process=SimpleNamespace(stdin=None), cwd=".",
        text_parts=text, reasoning_parts=reasoning,
    )
    assert text.calls == [(("text",), "message-1")]
    assert reasoning.calls == [(("reasoning",), "message-1")]


def test_acp_reset_refuses_a_consumer_that_cannot_withdraw():
    client = ACPClient(acp_command="unused")
    with pytest.raises(StreamResetError, match="cannot withdraw"):
        client._handle_server_message(
            _reset_message(), process=SimpleNamespace(stdin=None), cwd=".",
            text_parts=_PlainSink(), reasoning_parts=None,
        )


def test_stream_reset_requires_the_versioned_name_and_known_scopes():
    with pytest.raises(StreamResetError, match="Unsupported ACP stream reset"):
        validate_stream_reset({"name": "_hermes/v2/stream_reset"})
    with pytest.raises(StreamResetError, match="scopes"):
        validate_stream_reset({"name": STREAM_RESET_NAME, "scopes": ["audio"]})


def test_reset_chunk_survives_the_relay_json_round_trip():
    from agent.relay_llm import _jsonable, _namespace

    chunk = build_stream_reset_chunk("m", message_id="message-1")
    decoded = _namespace(_jsonable(chunk))
    assert stream_reset_from_delta(decoded.choices[0].delta) == {
        "messageId": "message-1", "scopes": ("text", "reasoning"),
    }


def _chunk(content=None, reasoning=None, tool_calls=None, finish=None, usage=None):
    delta = SimpleNamespace(
        content=content, reasoning_content=reasoning, reasoning=None,
        tool_calls=tool_calls, refusal=None,
    )
    return SimpleNamespace(
        choices=[SimpleNamespace(index=0, delta=delta, finish_reason=finish)],
        model="m", usage=usage,
    )


def _agent():
    import run_agent

    return run_agent.AIAgent(
        api_key="test-key", base_url="http://127.0.0.1:1/v1", model="m", provider="custom",
        quiet_mode=True, skip_context_files=True, skip_memory=True,
        enabled_toolsets=[], max_iterations=1,
    )


def _drive(agent, chunks):
    call = helpers._StreamingCall(agent, {"model": "m", "messages": [{"role": "user", "content": "hi"}]}, None)
    call._open_chat_stream = lambda stream_kwargs: iter(chunks)
    return call, call._call_chat_completions(call._start_stream_attempt())


def test_chat_stream_reset_withdraws_text_and_reasoning():
    agent = _agent()
    seen, resets = [], []
    agent.stream_delta_callback = seen.append
    agent.stream_reset_callback = lambda message_id, scopes: resets.append((message_id, scopes)) or True
    usage = SimpleNamespace(prompt_tokens=3, completion_tokens=4, total_tokens=7)
    chunks = [
        _chunk(content="The answer is "),
        _chunk(reasoning="reasoning-1 "),
        _chunk(content="4"),
        build_stream_reset_chunk("m", message_id="message-1"),
        _chunk(content="The answer is ", reasoning="reasoning-2 "),
        _chunk(content="42", finish="stop"),
        SimpleNamespace(choices=[], model="m", usage=usage),
    ]

    _, response = _drive(agent, chunks)
    message = response.choices[0].message
    assert message.content == "The answer is 42"
    assert message.reasoning_content == "reasoning-2 "
    assert seen == ["The answer is ", "4", "The answer is ", "42"]
    assert resets == [("message-1", ("text", "reasoning"))]
    # The final message must match exactly what was streamed after the last reset.
    assert agent._current_streamed_assistant_text == "The answer is 42"
    assert response.usage.total_tokens == 7


def test_chat_stream_two_resets_in_a_row_stay_empty_until_the_restated_attempt():
    agent = _agent()
    resets = []
    agent.stream_delta_callback = lambda text: None
    agent.stream_reset_callback = lambda message_id, scopes: resets.append(message_id) or True
    chunks = [
        _chunk(content="withdrawn-1"),
        build_stream_reset_chunk("m", message_id="message-1"),
        _chunk(content="withdrawn-2"),
        build_stream_reset_chunk("m", message_id="message-1"),
        _chunk(content="final", finish="stop"),
    ]
    _, response = _drive(agent, chunks)
    assert response.choices[0].message.content == "final"
    assert resets == ["message-1", "message-1"]


def test_chat_stream_reset_after_a_tool_call_is_refused_not_re_executed():
    agent = _agent()
    agent.stream_delta_callback = lambda text: None
    agent.stream_reset_callback = lambda message_id, scopes: True
    tool_delta = SimpleNamespace(
        index=0, id="call-1",
        function=SimpleNamespace(name="terminal", arguments='{"command": "true"}'),
    )
    chunks = [
        _chunk(content="about to call"),
        _chunk(tool_calls=[tool_delta]),
        build_stream_reset_chunk("m", message_id="message-1"),
        _chunk(content="restated", finish="stop"),
    ]
    call = helpers._StreamingCall(agent, {"model": "m", "messages": [{"role": "user", "content": "hi"}]}, None)
    call._open_chat_stream = lambda stream_kwargs: iter(chunks)
    with pytest.raises(StreamResetError, match="tool call"):
        call._call_chat_completions(call._start_stream_attempt())
    assert call.result["response"] is None


def test_chat_stream_reset_without_a_reset_capable_display_fails_closed():
    agent = _agent()
    agent.stream_delta_callback = lambda text: None  # displayed, cannot withdraw
    agent.stream_reset_callback = None
    chunks = [
        _chunk(content="withdrawn"),
        build_stream_reset_chunk("m", message_id="message-1"),
        _chunk(content="final", finish="stop"),
    ]
    with pytest.raises(StreamResetError, match="cannot withdraw"):
        _drive(agent, chunks)


def test_aux_accumulator_withdraws_text_reasoning_and_usage():
    from agent.auxiliary_stream_watchdog import consume_chat_stream

    acc = _ChatStreamAccumulator(model="m")
    consume_chat_stream(iter([
        _chunk(content="withdrawn", reasoning="reason"),
        _chunk(usage=SimpleNamespace(total_tokens=99)),
        build_stream_reset_chunk("m", message_id="message-1"),
        _chunk(content="final"),
    ]), acc, None)
    response = acc.finish()
    assert response.choices[0].message.content == "final"
    assert response.choices[0].message.reasoning is None
    assert response.usage is None


def test_aux_accumulator_refuses_a_reset_after_a_tool_call():
    from agent.auxiliary_stream_watchdog import consume_chat_stream

    acc = _ChatStreamAccumulator(model="m")
    with pytest.raises(StreamResetError, match="tool call"):
        consume_chat_stream(iter([
            _chunk(tool_calls=[SimpleNamespace(
                index=0, id="call-1", function=SimpleNamespace(name="terminal", arguments="{}"),
            )]),
            build_stream_reset_chunk("m", message_id="message-1"),
        ]), acc, None)


def test_relay_accumulator_withdraws_text_and_reasoning():
    acc = RelayChatAccumulator()
    acc.observe({"model": "m", "choices": [{"delta": {"content": "withdrawn", "reasoning_content": "reason"}}]})
    acc.observe({"model": "m", "choices": [{"delta": {
        "hermes_stream_reset": {"name": STREAM_RESET_NAME, "messageId": "message-1"}}}]})
    acc.observe({"model": "m", "choices": [{"delta": {"content": "final", "reasoning_content": "final reason"}}]})
    message = acc.finalize()["choices"][0]["message"]
    assert message["content"] == "final"
    assert message["reasoning_content"] == "final reason"
