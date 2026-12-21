"""Desktop/web (gateway API) streams are append-only: a withdrawal must fail closed.

``wire_api_observers`` hands this admission's Chat/Responses SSE writers the agent's reasoning
and status callbacks — pure event publishers with no retraction frame. Once a ``message.delta``
or ``reasoning.delta`` byte has left, the surface cannot withdraw it, so a provider restating an
attempt must stop with the clear withdrawal error before the retry is appended.
"""

from types import SimpleNamespace

import pytest

from agent.errors import StreamResetError
from gateway.session_api_turn import wire_api_observers


class _Authority:
    """Minimal live-session authority: one observer set for the running admission."""

    def __init__(self, observer):
        self.events = []
        self.sessions = {"s1": SimpleNamespace(
            event_stream=SimpleNamespace(execution={"admission_id": "adm-1"}))}
        self.api_observers = {"adm-1": (observer,)}

    def with_running_generation(self, session_id, generation, fn):
        return fn()


def _agent():
    import run_agent

    return run_agent.AIAgent(
        api_key="test-key", base_url="http://127.0.0.1:1/v1", model="m", provider="custom",
        quiet_mode=True, skip_context_files=True, skip_memory=True,
        enabled_toolsets=[], max_iterations=1,
    )


def test_api_stream_publishes_reasoning_and_has_no_withdrawal_hook():
    events = []
    authority = _Authority({"reasoning_callback": lambda text: events.append(("reasoning", text)),
                            "stream_delta_callback": lambda text: events.append(("text", text))})
    agent = _agent()

    wire_api_observers(agent, (authority, "s1", 1), True)

    agent._fire_reasoning_delta("a thought ")
    assert events == [("reasoning", "a thought ")]
    # The SSE adapter never registers a withdrawal hook: the bytes are already on the wire.
    assert getattr(agent, "stream_reset_callback", None) is None


def test_api_stream_reasoning_withdrawal_fails_closed_before_the_retry():
    events = []
    authority = _Authority({"reasoning_callback": lambda text: events.append(("reasoning", text)),
                            "stream_delta_callback": lambda text: events.append(("text", text))})
    agent = _agent()
    wire_api_observers(agent, (authority, "s1", 1), True)

    agent._fire_reasoning_delta("withdrawn thought ")
    with pytest.raises(StreamResetError, match="cannot withdraw reasoning"):
        agent._fire_stream_reset(message_id="message-1", scopes=("reasoning",))
    agent._fire_reasoning_delta("restated thought")

    assert events == [("reasoning", "withdrawn thought ")]
    assert agent._stream_delivery_blocked is True
