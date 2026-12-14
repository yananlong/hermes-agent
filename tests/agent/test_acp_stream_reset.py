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
from agent.stream_reset import (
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


def test_acp_reset_refuses_a_sink_that_rejects_the_withdrawal():
    class _RefusingSink(list):
        def reset(self, scopes, *, message_id=""):
            return False

    client = ACPClient(acp_command="unused")
    with pytest.raises(StreamResetError, match="refused to withdraw"):
        client._handle_server_message(
            _reset_message(), process=SimpleNamespace(stdin=None), cwd=".",
            text_parts=_RefusingSink(["t"]), reasoning_parts=None,
        )


def test_acp_reasoning_only_reset_leaves_the_text_sink_alone():
    client = ACPClient(acp_command="unused")
    text, reasoning = ["kept text"], _ResetSink(["withdrawn reason"])
    client._handle_server_message(
        _reset_message(scopes=["reasoning"]), process=SimpleNamespace(stdin=None), cwd=".",
        text_parts=text, reasoning_parts=reasoning,
    )
    assert text == ["kept text"]
    assert reasoning == [] and reasoning.calls == [(("reasoning",), "message-1")]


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


# ── withdrawal honesty: every consumer hears about it, or the stream fails ──────────────
#
# Defect A: a reasoning-only attempt (a reasoning_callback, no stream_reset_callback) was
# silently kept — both the withdrawn and the restated reasoning reached the pane.
# Defect B: a reset callback returning False was read as success by ``_call_quietly``.


def _scoped_reset(*, scopes):
    return build_stream_reset_chunk("m", message_id="message-1", scopes=tuple(scopes))


def test_reasoning_only_reset_without_a_reset_callback_fails_closed():
    agent = _agent()
    shown = []
    agent.reasoning_callback = shown.append
    chunks = [
        _chunk(reasoning="withdrawn reasoning; "),
        _scoped_reset(scopes=("reasoning",)),
        _chunk(reasoning="final reasoning", finish="stop"),
    ]

    with pytest.raises(StreamResetError, match="cannot withdraw reasoning"):
        _drive(agent, chunks)
    # The retried attempt's reasoning never reaches the pane that kept the withdrawn one.
    assert shown == ["withdrawn reasoning; "]


def test_reset_callback_returning_false_is_honoured_as_a_refusal():
    agent = _agent()
    shown = []
    agent.stream_delta_callback = shown.append
    agent.stream_reset_callback = lambda *_: False
    chunks = [
        _chunk(content="withdrawn text; "),
        _scoped_reset(scopes=("text",)),
        _chunk(content="final text", finish="stop"),
    ]

    with pytest.raises(StreamResetError, match="cannot withdraw text"):
        _drive(agent, chunks)
    assert shown == ["withdrawn text; "]


def test_reset_callback_that_raises_is_honoured_as_a_refusal():
    agent = _agent()
    shown = []
    agent.reasoning_callback = shown.append

    def _boom(*_args):
        raise RuntimeError("pane closed")

    agent.stream_reset_callback = _boom
    chunks = [
        _chunk(reasoning="withdrawn reasoning; "),
        _scoped_reset(scopes=("reasoning",)),
        _chunk(reasoning="final reasoning", finish="stop"),
    ]

    with pytest.raises(StreamResetError, match="cannot withdraw reasoning"):
        _drive(agent, chunks)
    assert shown == ["withdrawn reasoning; "]


def test_text_only_reset_keeps_reasoning_the_provider_did_not_withdraw():
    agent = _agent()
    text, reasoning, resets = [], [], []
    agent.stream_delta_callback = text.append
    agent.reasoning_callback = reasoning.append
    agent.stream_reset_callback = (
        lambda message_id, scopes: resets.append((message_id, tuple(scopes))) or True)
    chunks = [
        _chunk(content="kept before ", reasoning="withdrawn reasoning "),
        _scoped_reset(scopes=("text",)),
        _chunk(content="restated text", reasoning="kept reasoning", finish="stop"),
    ]

    _, response = _drive(agent, chunks)
    message = response.choices[0].message
    assert message.content == "restated text"
    assert message.reasoning_content == "withdrawn reasoning kept reasoning"
    assert resets == [("message-1", ("text",))]
    # The reasoning pane was never told to withdraw: its output was not in the reset scope.
    assert reasoning == ["withdrawn reasoning ", "kept reasoning"]
    assert text == ["kept before ", "restated text"]


def test_reasoning_only_reset_keeps_text_the_provider_did_not_withdraw():
    agent = _agent()
    text, reasoning, resets = [], [], []
    agent.stream_delta_callback = text.append
    agent.reasoning_callback = reasoning.append
    agent.stream_reset_callback = (
        lambda message_id, scopes: resets.append((message_id, tuple(scopes))) or True)
    chunks = [
        _chunk(content="kept text ", reasoning="withdrawn reasoning "),
        _scoped_reset(scopes=("reasoning",)),
        _chunk(content=" tail", reasoning="restated reasoning", finish="stop"),
    ]

    _, response = _drive(agent, chunks)
    message = response.choices[0].message
    assert message.content == "kept text  tail"
    assert message.reasoning_content == "restated reasoning"
    assert resets == [("message-1", ("reasoning",))]
    assert text == ["kept text ", " tail"]


def test_two_scoped_resets_in_a_row_withdraw_only_their_own_channel():
    agent = _agent()
    text, resets = [], []
    agent.stream_delta_callback = text.append
    agent.reasoning_callback = lambda _text: None
    agent.stream_reset_callback = (
        lambda message_id, scopes: resets.append(tuple(scopes)) or True)
    chunks = [
        _chunk(content="first text ", reasoning="first reasoning "),
        _scoped_reset(scopes=("text",)),
        _chunk(content="second text "),
        _scoped_reset(scopes=("reasoning",)),
        _chunk(content="final text", reasoning="final reasoning", finish="stop"),
    ]

    _, response = _drive(agent, chunks)
    message = response.choices[0].message
    assert message.content == "second text final text"
    assert message.reasoning_content == "final reasoning"
    assert resets == [("text",), ("reasoning",)]
    assert text == ["first text ", "second text ", "final text"]


def test_multi_consumer_refusal_fails_closed_before_the_retry_is_appended():
    agent = _agent()
    text, reasoning = [], []
    agent.stream_delta_callback = text.append
    agent.reasoning_callback = reasoning.append
    agent.stream_reset_callback = lambda *_: False
    chunks = [
        _chunk(content="withdrawn text ", reasoning="withdrawn reasoning "),
        _scoped_reset(scopes=("text", "reasoning")),
        _chunk(content="final text", reasoning="final reasoning", finish="stop"),
    ]

    with pytest.raises(StreamResetError, match="cannot withdraw text and reasoning"):
        _drive(agent, chunks)
    assert text == ["withdrawn text "]
    assert reasoning == ["withdrawn reasoning "]


def test_reset_refusal_ends_the_stream_instead_of_returning_a_partial_stub(monkeypatch):
    """The stream-error handler must not turn a refused withdrawal into a length stub: the
    retried attempt would then be appended after output the consumer still shows."""
    agent = _agent()
    agent.platform = "cron"  # inline request path (delegated/cron), no worker thread
    agent.stream_delta_callback = lambda _text: None
    agent.stream_reset_callback = lambda *_: False
    chunks = [
        _chunk(content="withdrawn text "),
        _scoped_reset(scopes=("text",)),
        _chunk(content="final text", finish="stop"),
    ]
    call = helpers._StreamingCall(agent, {"model": "m", "messages": [{"role": "user", "content": "hi"}]}, None)
    call._open_chat_stream = lambda stream_kwargs: iter(chunks)

    with pytest.raises(StreamResetError, match="cannot withdraw text"):
        call.run()
    assert call.result["response"] is None


def test_relay_accumulator_honours_reset_scopes():
    kept = RelayChatAccumulator()
    kept.observe({"model": "m", "choices": [{"delta": {
        "content": "kept text ", "reasoning_content": "withdrawn reason "}}]})
    kept.observe({"model": "m", "choices": [{"delta": {"hermes_stream_reset": {
        "name": STREAM_RESET_NAME, "messageId": "message-1", "scopes": ["reasoning"]}}}]})
    kept.observe({"model": "m", "choices": [{"delta": {"reasoning_content": "final reason"}}]})
    message = kept.finalize()["choices"][0]["message"]
    assert message["content"] == "kept text "
    assert message["reasoning_content"] == "final reason"

    reasoned = RelayChatAccumulator()
    reasoned.observe({"model": "m", "choices": [{"delta": {
        "content": "withdrawn text ", "reasoning_content": "kept reason "}}]})
    reasoned.observe({"model": "m", "choices": [{"delta": {"hermes_stream_reset": {
        "name": STREAM_RESET_NAME, "messageId": "message-1", "scopes": ["text"]}}}]})
    reasoned.observe({"model": "m", "choices": [{"delta": {"content": "final text"}}]})
    message = reasoned.finalize()["choices"][0]["message"]
    assert message["content"] == "final text"
    assert message["reasoning_content"] == "kept reason "


def test_reset_event_survives_the_relay_wire_and_never_reaches_the_answer():
    """The reset travels as data through Relay's JSON collector and is still the versioned
    event on the far side; its payload never becomes assistant text."""
    from agent.relay_llm import _jsonable, _namespace

    chunk = build_stream_reset_chunk("m", message_id="message-1", scopes=("reasoning",))
    wire = _jsonable(chunk)
    decoded = _namespace(wire)
    assert stream_reset_from_delta(decoded.choices[0].delta) == {
        "messageId": "message-1", "scopes": ("reasoning",),
    }
    acc = RelayChatAccumulator()
    acc.observe({"model": "m", "choices": [{"delta": {"reasoning_content": "withdrawn"}}]})
    acc.observe(wire)
    acc.observe({"model": "m", "choices": [{"delta": {"reasoning_content": "final"}}]})
    message = acc.finalize()["choices"][0]["message"]
    assert message["content"] is None
    assert message["reasoning_content"] == "final"


def test_aux_accumulator_honours_reset_scopes():
    from agent.auxiliary_stream_watchdog import consume_chat_stream

    kept = _ChatStreamAccumulator(model="m")
    consume_chat_stream(iter([
        _chunk(content="kept text ", reasoning="withdrawn reason "),
        build_stream_reset_chunk("m", message_id="message-1", scopes=("reasoning",)),
        _chunk(reasoning="final reason"),
    ]), kept, None)
    response = kept.finish()
    assert response.choices[0].message.content == "kept text "
    assert response.choices[0].message.reasoning == "final reason"

    reasoned = _ChatStreamAccumulator(model="m")
    consume_chat_stream(iter([
        _chunk(content="withdrawn text ", reasoning="kept reason "),
        build_stream_reset_chunk("m", message_id="message-1", scopes=("text",)),
        _chunk(content="final text"),
    ]), reasoned, None)
    response = reasoned.finish()
    assert response.choices[0].message.content == "final text"
    assert response.choices[0].message.reasoning == "kept reason "


def test_turn_ends_with_the_withdrawal_message_and_is_not_retried():
    """A refused withdrawal must not spend more provider calls: no retry, no fallback, and the
    user sees the withdrawal's own message as the turn's outcome."""
    from agent.turn_api_error import handle_api_error

    seen = []
    agent = SimpleNamespace(
        thinking_callback=None,
        _flush_status_buffer=lambda: seen.append("flush"),
        _emit_diagnostic_status=lambda text: seen.append(text),
        _persist_session=lambda messages, history: seen.append("persist"),
    )
    error = StreamResetError(
        "Provider restarted message message-1 mid-stream, but the active stream display cannot "
        "withdraw reasoning it already showed. Refusing to continue with withdrawn output.")

    verdict = handle_api_error(
        agent, api_error=error, _retry=None, thinking_spinner=None, messages=[], api_messages=[],
        api_kwargs={}, system_message=None, active_system_prompt=None, conversation_history=[],
        approx_tokens=0, retry_count=1, max_retries=3, compression_attempts=0,
        max_compression_attempts=3, api_call_count=1, api_request_id="req", api_start_time=0.0,
        effective_task_id="task", turn_id="turn",
    )

    assert verdict.action == "return", "a refused withdrawal is terminal, never retried"
    assert verdict.retry_count == 1
    assert verdict.result["failed"] is True
    assert verdict.result["api_calls"] == 1
    assert "cannot withdraw reasoning" in verdict.result["final_response"]
    assert "persist" in seen


def test_reset_with_nothing_shown_continues_cleanly():
    """A consumer that has displayed nothing in the reset scope (cron, a quiet turn, a callback
    that rejects deltas) has nothing to withdraw: the restated attempt is kept."""
    agent = _agent()
    chunks = [
        build_stream_reset_chunk("m", message_id="message-1"),
        _chunk(content="final", finish="stop"),
    ]

    _, response = _drive(agent, chunks)
    assert response.choices[0].message.content == "final"


def test_text_only_reset_without_a_hook_continues_when_only_reasoning_was_shown():
    agent = _agent()
    reasoning = []
    agent.reasoning_callback = reasoning.append
    chunks = [
        _chunk(reasoning="pane thought "),
        _scoped_reset(scopes=("text",)),
        _chunk(content="final text", reasoning=" more thought", finish="stop"),
    ]

    _, response = _drive(agent, chunks)
    message = response.choices[0].message
    assert message.content == "final text"
    assert message.reasoning_content == "pane thought  more thought"
    assert reasoning == ["pane thought ", " more thought"]


# ── the asynchronous auxiliary aggregator honours the same withdrawal ───────────────────
#
# The sync aggregator applies a withdrawal through ``consume_chat_stream``; the async twin must
# apply the identical rule. These drive the REAL async aggregator with a real event loop, so a
# consumer that drops the reset (printing ``withdrawn final``) fails here.


class _AsyncChunks:
    """Async chunk iterator exposing ``close`` like an SDK stream (one-shot, records the close)."""

    def __init__(self, items):
        self._items = list(items)
        self.closed = 0

    def __aiter__(self):
        return self

    async def __anext__(self):
        if not self._items:
            raise StopAsyncIteration
        return self._items.pop(0)

    def close(self):
        self.closed += 1


class _ACloseOnlyChunks:
    """Async-only stream: ``_close_chunk_stream(..., allow_aclose=True)`` must await ``aclose``."""

    def __init__(self, items):
        self._items = list(items)
        self.closed = 0

    def __aiter__(self):
        return self

    async def __anext__(self):
        if not self._items:
            raise StopAsyncIteration
        return self._items.pop(0)

    async def aclose(self):
        self.closed += 1


def _aggregate_async(chunks):
    import asyncio

    from agent.auxiliary_client import _aggregate_chat_stream_async

    return asyncio.run(_aggregate_chat_stream_async(chunks, model="m"))


def test_async_aux_aggregator_honours_a_withdrawal():
    """The reported defect: a reset between two content chunks must leave only the restatement."""
    stream = _AsyncChunks([
        _chunk(content="withdrawn "),
        build_stream_reset_chunk("m", message_id="message-1"),
        _chunk(content="final"),
    ])
    response = _aggregate_async(stream)
    assert response.choices[0].message.content == "final"
    assert stream.closed == 1


def test_async_aux_aggregator_matches_the_sync_aggregator():
    """Same frames through both wires: the aggregated message cannot depend on sync vs async."""
    from agent.auxiliary_client import _aggregate_chat_stream

    frames = [
        _chunk(content="withdrawn ", reasoning="withdrawn reason "),
        build_stream_reset_chunk("m", message_id="message-1"),
        _chunk(content="final", reasoning="final reason", finish="stop"),
    ]
    sync_message = _aggregate_chat_stream(iter(frames), model="m").choices[0].message
    async_message = _aggregate_async(_AsyncChunks(frames)).choices[0].message
    assert async_message.content == sync_message.content == "final"
    assert async_message.reasoning == sync_message.reasoning == "final reason"


def test_async_aux_aggregator_honours_reset_scopes():
    kept = _aggregate_async(_AsyncChunks([
        _chunk(content="kept text ", reasoning="withdrawn reason "),
        _scoped_reset(scopes=("reasoning",)),
        _chunk(reasoning="final reason"),
    ]))
    assert kept.choices[0].message.content == "kept text "
    assert kept.choices[0].message.reasoning == "final reason"

    reasoned = _aggregate_async(_AsyncChunks([
        _chunk(content="withdrawn text ", reasoning="kept reason "),
        _scoped_reset(scopes=("text",)),
        _chunk(content="final text"),
    ]))
    assert reasoned.choices[0].message.content == "final text"
    assert reasoned.choices[0].message.reasoning == "kept reason "


def test_async_aux_aggregator_refuses_a_reset_after_a_tool_call():
    """The sync refusal (a tool call cannot be un-executed) must be the async refusal too."""
    from agent.auxiliary_client import _aggregate_chat_stream

    frames = [
        _chunk(tool_calls=[SimpleNamespace(
            index=0, id="call-1", function=SimpleNamespace(name="terminal", arguments="{}"),
        )]),
        build_stream_reset_chunk("m", message_id="message-1"),
        _chunk(content="restated"),
    ]
    with pytest.raises(StreamResetError) as sync_exc:
        _aggregate_chat_stream(iter(frames), model="m")
    stream = _AsyncChunks(frames)
    returned = None
    with pytest.raises(StreamResetError) as async_exc:
        returned = _aggregate_async(stream)
    assert returned is None, "a refused withdrawal must not return a response carrying the tool call"
    assert str(async_exc.value) == str(sync_exc.value)
    assert "tool call" in str(async_exc.value)
    assert stream.closed == 1


def test_async_aux_aggregator_drops_withdrawn_usage_and_keeps_post_reset_usage():
    response = _aggregate_async(_AsyncChunks([
        _chunk(content="withdrawn", usage=SimpleNamespace(total_tokens=99)),
        build_stream_reset_chunk("m", message_id="message-1"),
        _chunk(content="final", usage=SimpleNamespace(total_tokens=42)),
    ]))
    assert response.choices[0].message.content == "final"
    assert response.usage.total_tokens == 42, "only the restated attempt's usage is billed"

    no_post_usage = _aggregate_async(_AsyncChunks([
        _chunk(content="withdrawn", usage=SimpleNamespace(total_tokens=99)),
        build_stream_reset_chunk("m", message_id="message-1"),
        _chunk(content="final"),
    ]))
    assert no_post_usage.usage is None, "the withdrawn attempt's usage must not be billed"


def test_async_aux_aggregator_handles_two_resets_in_a_row():
    response = _aggregate_async(_AsyncChunks([
        _chunk(content="withdrawn one "),
        build_stream_reset_chunk("m", message_id="message-1"),
        _chunk(content="withdrawn two "),
        build_stream_reset_chunk("m", message_id="message-2"),
        _chunk(content="final", finish="stop"),
    ]))
    assert response.choices[0].message.content == "final"
    assert response.choices[0].finish_reason == "stop"


def test_async_aux_aggregator_without_a_reset_is_unchanged():
    tool_call = SimpleNamespace(
        index=0, id="call-9", function=SimpleNamespace(name="lookup", arguments='{"q":"x"}'),
    )
    usage = SimpleNamespace(total_tokens=7)
    response = _aggregate_async(_AsyncChunks([
        _chunk(content="part1 ", reasoning="thought "),
        _chunk(tool_calls=[tool_call]),
        _chunk(content="part2", finish="tool_calls", usage=usage),
    ]))
    message = response.choices[0].message
    assert message.content == "part1 part2"
    assert message.reasoning == "thought "
    assert message.tool_calls[0].function.name == "lookup"
    assert message.tool_calls[0].function.arguments == '{"q":"x"}'
    assert response.choices[0].finish_reason == "tool_calls"
    assert response.usage.total_tokens == 7


def test_async_aux_aggregator_closes_the_stream_on_every_path():
    normal = _AsyncChunks([_chunk(content="ok", finish="stop")])
    _aggregate_async(normal)
    assert normal.closed == 1

    aclose_only = _ACloseOnlyChunks([
        _chunk(content="withdrawn "),
        build_stream_reset_chunk("m", message_id="message-1"),
        _chunk(content="final"),
    ])
    _aggregate_async(aclose_only)
    assert aclose_only.closed == 1

    refusing = _ACloseOnlyChunks([
        _chunk(tool_calls=[SimpleNamespace(
            index=0, id="call-1", function=SimpleNamespace(name="terminal", arguments="{}"),
        )]),
        build_stream_reset_chunk("m", message_id="message-1"),
    ])
    with pytest.raises(StreamResetError):
        _aggregate_async(refusing)
    assert refusing.closed == 1, "a refused withdrawal must still close the stream"
