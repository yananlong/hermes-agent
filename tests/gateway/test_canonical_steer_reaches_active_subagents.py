"""A web-UI steer must reach the subagents the parent turn is blocked on (#112095).

The user's report: "steering prompt is sent to queue when subagents are active". A parent that is
inside ``delegate_task`` cannot drain its own steer buffer until the tool returns — i.e. after the
children finish — so a correction that lands on the parent alone sits unread for the whole
delegation. Every gateway steer entry point fans the text out to ``_active_children``
(``gateway/session_busy_controls.py::steer_active_children``, whose entry points
tests/gateway/test_busy_steer_subagent_fanout.py covers); the JSON-RPC entry point the web UI and
the TUI use is ``session.steer`` / ``session.redirect`` through ``gateway/session_busy_controls.py::
correct``.

These contracts pin the JSON-RPC half: with a live delegation, an accepted correction reaches the
children (the work actually running) and still reaches the parent's own next iteration. Neither
verb aborts a child: the fan-out is ``child.steer`` only, never ``interrupt``. They also pin the
two settlement edges a fan-out creates:

- a fan-out that cannot take its snapshot must not turn an accepted, journaled steer into an error
  (the client's resend would duplicate it);
- a fan-out that reached the children settles the parent's ticket as delivered: a parent whose turn
  ends before its own next drain must not make the settlement run the same words again.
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
from tests.gateway.test_steer_redirect_durable_projection import _CorrectingAgent, _journal_entries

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


class _BadLock:
    """A parent lock that cannot be entered (a snapshot failure the steer must survive)."""

    def __enter__(self):
        raise RuntimeError('children lock unavailable')

    def __exit__(self, *exc):
        return False


async def _running_turn_with_children(tmp_path, monkeypatch, ran=None):
    """A claimed turn whose agent is blocked inside ``delegate_task`` with two live children."""
    db, authority = _authority(tmp_path, monkeypatch)
    agent = _CorrectingAgent(db, 's')
    children = [_Child(), _Child()]
    agent._active_children = list(children)
    claimed = asyncio.Event()
    release = asyncio.Event()

    async def execute(authority, ref, row):
        if ran is not None:
            ran.append(row['payload']['text'])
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


@pytest.mark.asyncio
async def test_a_failing_children_snapshot_keeps_the_accepted_steer(tmp_path, monkeypatch):
    """The steer is already in the parent and journaled when the fan-out runs: a snapshot failure
    must not answer the client an error — whose resend would duplicate the correction — nor forget
    the journal entry that makes the words durable."""
    db, authority, connection, agent, _children, generation, release = (
        await _running_turn_with_children(tmp_path, monkeypatch)
    )
    agent._active_children_lock = _BadLock()
    with db:
        reply = await correct(connection, REF, {'session_id': 's', 'text': STEER_TEXT,
                                                'execution_generation': generation}, verb='steer')
        assert reply['status'] == 'queued', reply
        assert agent._drain_pending_steer() == STEER_TEXT, 'the parent took the words'
        assert [entry['text'] for entry in _journal_entries(db)] == [STEER_TEXT], (
            'the journal must still hold the accepted correction')
        release.set()
        await asyncio.wait_for(authority.sessions['s'].task, 5)


@pytest.mark.asyncio
async def test_a_correction_the_children_consumed_is_not_requeued_as_a_new_prompt(tmp_path, monkeypatch):
    """The parent's turn can end before its own next drain. The children already applied the words,
    so the settlement must drop the journal entry instead of running the same text a second time
    as a new queued admission."""
    ran = []
    db, authority, connection, _agent, children, generation, release = (
        await _running_turn_with_children(tmp_path, monkeypatch, ran)
    )
    with db:
        reply = await correct(connection, REF, {'session_id': 's', 'text': STEER_TEXT,
                                                'execution_generation': generation}, verb='steer')
        assert reply['status'] == 'queued', reply
        assert [child.steers for child in children] == [[STEER_TEXT], [STEER_TEXT]]
        # The turn ends without draining the parent's own buffer.
        release.set()
        await asyncio.wait_for(authority.sessions['s'].task, 5)
        # The settlement must drop the entry: nothing requeues the words as a second admission.
        assert [row.request_id for row in authority.persistence.admissions.list(session_id='s', pending_only=False)] == ['wait']
        assert ran == ['wait'], 'the words the children already applied ran again as a new prompt'
        assert _journal_entries(db) == [], 'the settled entry must leave the journal'
