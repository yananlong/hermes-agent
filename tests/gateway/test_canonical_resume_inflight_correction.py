"""A canonical ``session.resume`` with an accepted-but-undelivered correction stays on its wire.

The producer (``gateway/session_controls.py::AuthorityConnection.resume``) projects the running
turn's journaled corrections as ``inflight`` so a reconnecting client rebuilds the correction
bubbles the live viewers already saw. ``CanonicalSnapshot`` must declare that field: the
canonical dispatcher validates every successful result against it (strictly under
``HERMES_TEST_ISOLATION``), and a key the model does not know is the "violates its wire
contract" log line this contract pins.
"""
import asyncio
from types import SimpleNamespace

import pytest

from gateway.session_busy_controls import correct
from gateway.session_contract import SessionActor
from gateway.session_controls import AuthorityConnection
from tests.gateway.test_session_authority_cancel_settlement import (
    ACTOR,
    REF,
    _authority,
    _submit,
    _wire_turn_agent,
)
from tests.gateway.test_steer_redirect_durable_projection import _CorrectingAgent, _journal_entries

STEER_TEXT = 'RIVER_STEER_9173'
VIEWER = SessionActor('human', 'owned', frozenset({'session:read', 'session:submit', 'session:control'}), 'ws')


@pytest.mark.asyncio
async def test_resume_with_a_pending_correction_validates_the_canonical_snapshot(tmp_path, monkeypatch):
    from gateway import session_finite

    db, authority = _authority(tmp_path, monkeypatch)
    agent = _CorrectingAgent(db, 's')
    claimed, release = asyncio.Event(), asyncio.Event()

    async def execute(authority, ref, row):
        claimed.set()
        await asyncio.wait_for(release.wait(), 5)
        return 'done'
    monkeypatch.setattr(session_finite, 'execute_finite_admission', execute)

    correcting = SimpleNamespace(authority=authority, actor=ACTOR)
    with db:
        await _submit(authority, 'wait')
        await asyncio.wait_for(claimed.wait(), 5)
        generation = authority._handle(REF).execution_generation
        await asyncio.to_thread(_wire_turn_agent, authority, generation, agent)
        agent._executing_tools = True
        reply = await correct(correcting, REF, {'session_id': 's', 'text': STEER_TEXT,
                                                'execution_generation': generation}, verb='steer')
        assert reply['status'] == 'queued', reply
        assert [entry['text'] for entry in _journal_entries(db)] == [STEER_TEXT]

        # A second viewer reconnecting mid-turn goes through the real dispatcher, which
        # validates the reply against ``CanonicalSnapshot`` (strict under tests).
        viewer = AuthorityConnection(authority, object(), {'user_id': 'human'})
        viewer.actor = VIEWER
        authority.events[VIEWER.transport_id] = object()
        response = await viewer.dispatch({'jsonrpc': '2.0', 'id': 1, 'method': 'session.resume',
                                          'params': {'session_id': 's'}})
        assert 'error' not in response, response
        result = response['result']
        from tui_gateway.contracts.canonical_sessions import CanonicalSnapshot
        snapshot = CanonicalSnapshot.model_validate(result)
        # ...and it carries the pending correction, so the reconnect can rebuild the bubble.
        assert snapshot.inflight is not None, result
        assert snapshot.inflight.corrections == [STEER_TEXT]
        assert snapshot.inflight.correction_ids == [reply['correction_id']]
        assert snapshot.inflight.correction_offsets == [0]

        release.set()
        await asyncio.wait_for(authority.sessions['s'].task, 5)
