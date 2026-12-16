"""ACP busy-chat corrections reach the subagents the turn is blocked on.

Two local ACP entry points apply the caller's words to the running agent: a plain prompt on a
running session redirects it (``HermesACPAgent._claim_turn_or_queue``) and the ``/steer`` slash
queues it (``SlashCommandsMixin._cmd_steer``). A parent inside ``delegate_task`` drains its own
buffer only after the tool returns — after the children finish — so the accepted correction must
also reach its running children
(``gateway/session_busy_controls.py::steer_active_children``), the rule every other steer entry
point applies.
"""

import threading

import pytest
from acp.schema import TextContentBlock

from tests.acp_adapter.test_acp_commands import make_agent_and_state

TEXT = "prefer the simpler fix"


class _Child:
    """A running subagent: ``steer`` is its own user-message queue."""

    def __init__(self):
        self.steered = []
        self._delegate_id = "child-1"

    def steer(self, text):
        self.steered.append(text)
        return True


def _running_turn_with_child():
    acp_agent, state, agent, _conn = make_agent_and_state()
    child = _Child()
    agent._active_children = [child]
    agent._active_children_lock = threading.Lock()
    state.is_running = True
    return acp_agent, state, agent, child


@pytest.mark.asyncio
async def test_a_busy_prompt_redirect_reaches_the_running_child():
    acp_agent, state, agent, child = _running_turn_with_child()

    response = await acp_agent.prompt(
        session_id=state.session_id, prompt=[TextContentBlock(type="text", text=TEXT)])

    assert response.stop_reason == "end_turn"
    assert agent.redirects == [TEXT]
    assert child.steered == [TEXT]


@pytest.mark.asyncio
async def test_the_steer_slash_reaches_the_running_child():
    acp_agent, state, agent, child = _running_turn_with_child()

    response = await acp_agent.prompt(
        session_id=state.session_id, prompt=[TextContentBlock(type="text", text=f"/steer {TEXT}")])

    assert response.stop_reason == "end_turn"
    assert agent.steers == [TEXT]
    assert child.steered == [TEXT]
