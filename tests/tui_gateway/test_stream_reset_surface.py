"""The TUI/desktop stream has no withdrawal event: a restated attempt must fail closed.

The gateway emits ``message.delta`` and ``reasoning.delta`` into the client's live buffer and
there is no frame that retracts what a client already painted (the turn-segment identity in
``tui_gateway.stream_segments`` de-duplicates frames; it cannot un-send them). So this surface
reports "cannot reset", and the core must refuse to append the retried attempt below the
withdrawn one instead of pretending the pane was cleared.
"""

import pytest

from tui_gateway import agent_callbacks
from agent.errors import StreamResetError


def _agent_with_tui_reasoning(monkeypatch, emitted):
    """A real agent whose reasoning pane is the TUI gateway's real ``reasoning.delta`` sink."""
    import run_agent

    monkeypatch.setattr(agent_callbacks, "_emit",
                        lambda event, sid, payload=None: emitted.append((event, sid, payload)),
                        raising=False)
    monkeypatch.setattr(agent_callbacks, "_session_show_reasoning", lambda sid: True, raising=False)
    monkeypatch.setattr(agent_callbacks, "_session_verbose", lambda sid: False, raising=False)

    agent = run_agent.AIAgent(
        api_key="test-key", base_url="http://127.0.0.1:1/v1", model="m", provider="custom",
        quiet_mode=True, skip_context_files=True, skip_memory=True,
        enabled_toolsets=[], max_iterations=1,
    )
    agent.reasoning_callback = lambda text: agent_callbacks._emit_reasoning_delta("sid-1", text)
    return agent


def test_tui_reasoning_delta_is_the_real_pane_event(monkeypatch):
    emitted = []
    agent = _agent_with_tui_reasoning(monkeypatch, emitted)

    agent._fire_reasoning_delta("thinking aloud ")

    assert emitted == [("reasoning.delta", "sid-1", {"text": "thinking aloud "})]
    assert agent._streamed_reasoning_parts == ["thinking aloud "]


def test_tui_reasoning_withdrawal_fails_closed_and_sends_no_retry_delta(monkeypatch):
    emitted = []
    agent = _agent_with_tui_reasoning(monkeypatch, emitted)

    agent._fire_reasoning_delta("abandoned thought ")
    with pytest.raises(StreamResetError, match="cannot withdraw reasoning"):
        agent._fire_stream_reset(message_id="message-1", scopes=("reasoning",))
    # Nothing after the refusal: the restated reasoning never reaches a pane that kept the first.
    agent._fire_reasoning_delta("restated thought")
    assert [payload["text"] for _event, _sid, payload in emitted] == ["abandoned thought "]
    assert agent._stream_delivery_blocked is True
