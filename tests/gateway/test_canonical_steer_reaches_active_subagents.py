"""A web-UI steer must reach the subagents the parent turn is blocked on (#112095).

The user's report: "steering prompt is sent to queue when subagents are active". A parent that is
inside ``delegate_task`` cannot drain its own steer buffer until the tool returns — i.e. after the
children finish — so a correction that lands on the parent alone sits unread for the whole
delegation. The platform busy path already fans every steer out to ``_active_children``
(``gateway/run_busy.py::_steer_running_agent``, tests/gateway/test_busy_steer_subagent_fanout.py);
the JSON-RPC entry point the web UI and the TUI use (``session.steer`` / ``session.redirect``
through ``gateway/session_busy_controls.py::correct``) did not.

These contracts pin the JSON-RPC half: with a live delegation, an accepted correction reaches the
children (the work actually running) and still reaches the parent's own next iteration. Neither
verb aborts a child: the fan-out is ``child.steer`` only, never ``interrupt``.
"""
import asyncio
from types import SimpleNamespace

import pytest

from gateway import session_finite
from gateway.session_busy_controls import correct
from tests.gateway.test_session_authority_cancel_settlement import (
    ACTOR,
    REF,
    _authority,
    _submit,
    _wire_turn_agent,
)
from tests.gateway.test_steer_redirect_durable_projection import _CorrectingAgent

STEER_TEXT = 'use the postgres branch instead'


class _Child:
    """A running subagent: ``steer`` is its own user-message queue, ``interrupt`` aborts it."""

    def __init__(self):
        self.steers = []
        self.interrupts = 0
        self._delegate_id = 'child-1'

    def steer(self, text):
        self.steers.append(text)
        return True

    def interrupt(self, *args, **kwargs):
        self.interrupts += 1
        return True


async def _running_turn_with_children(tmp_path, monkeypatch):
    """A claimed turn whose agent is blocked inside ``delegate_task`` with two live children."""
    db, authority = _authority(tmp_path, monkeypatch)
    agent = _CorrectingAgent(db, 's')
    children = [_Child(), _Child()]
    agent._active_children = list(children)
    claimed = asyncio.Event()
    release = asyncio.Event()

    async def execute(authority, ref, row):
        claimed.set()
        await asyncio.wait_for(release.wait(), 5)
        return 'done'

    monkeypatch.setattr(session_finite, 'execute_finite_admission', execute)
    connection = SimpleNamespace(authority=authority, actor=ACTOR)
    await _submit(authority, 'wait')
    await asyncio.wait_for(claimed.wait(), 5)
    generation = authority._handle(REF).execution_generation
    await asyncio.to_thread(_wire_turn_agent, authority, generation, agent)
    # ``delegate_task`` is one blocking tool call: the parent cannot drain its steer buffer
    # until every child returns.
    agent._executing_tools = True
    return db, authority, connection, agent, children, generation, release


@pytest.mark.asyncio
async def test_accepted_steer_reaches_the_running_children(tmp_path, monkeypatch):
    db, authority, connection, agent, children, generation, release = (
        await _running_turn_with_children(tmp_path, monkeypatch)
    )
    with db:
        reply = await correct(connection, REF, {'session_id': 's', 'text': STEER_TEXT,
                                                'execution_generation': generation}, verb='steer')
        assert reply['status'] == 'queued', reply
        # The work actually running — the children — gets the words now, not after they finish.
        assert [child.steers for child in children] == [[STEER_TEXT], [STEER_TEXT]]
        # ...and the parent still reads them at its own next iteration (nothing is moved away).
        assert agent._drain_pending_steer() == STEER_TEXT
        # The fan-out is a steer, never an abort: no child is interrupted by a correction.
        assert [child.interrupts for child in children] == [0, 0]
        release.set()
        await asyncio.wait_for(authority.sessions['s'].task, 5)


@pytest.mark.asyncio
async def test_accepted_redirect_while_tools_run_reaches_the_running_children(tmp_path, monkeypatch):
    """The desktop's busy Enter is ``session.redirect`` (interrupt mode); during a tool batch it
    degrades to a buffered steer, so it needs the same fan-out."""
    db, authority, connection, _agent, children, generation, release = (
        await _running_turn_with_children(tmp_path, monkeypatch)
    )
    with db:
        reply = await correct(connection, REF, {'session_id': 's', 'text': STEER_TEXT,
                                                'execution_generation': generation}, verb='redirect')
        assert reply['status'] == 'redirected', reply
        assert [child.steers for child in children] == [[STEER_TEXT], [STEER_TEXT]]
        assert [child.interrupts for child in children] == [0, 0]
        release.set()
        await asyncio.wait_for(authority.sessions['s'].task, 5)
