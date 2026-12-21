"""The stored-children roster of ``subagent.list`` (``gateway/subagent_stored_roster.py``): the
durable enumeration a reopened parent needs once the live registry no longer knows its children.

The end-to-end view (both RPC transports) is in ``test_session_subagent_transcript.py`` and
``tests/tui_gateway/test_subagent_stored_roster.py``; these cases pin the roster builder itself
against a real profile store: rotation collapse, nesting, the ledger's enrichment, the bound, and
the walks that must stay empty (foreign conversations, branches, unknown ids).
"""

import threading
from types import SimpleNamespace

import pytest


def _seed(store):
    """One conversation's children as the store holds them, seeded in start order so the roster's
    newest-first order is stable: a live child, a finished child that rotated once (with its
    delegation-ledger record), that child's own worker, an unfinished child, and two children that
    are not this conversation's (another conversation's, and a branch's)."""
    from tests.fixtures.storage_seed import seed_session

    def child(sid, sub, *, parent_session_id, delegator, end=None):
        seed_session(store, sid, 'subagent', parent_session_id=parent_session_id,
                     model_config={'_delegate_from': delegator, '_subagent_id': sub})
        if end:
            store.sessions.end(sid, end)

    seed_session(store, 'ui-conv', 'gui')
    child('kid-live', 'sa-live', parent_session_id='ui-conv', delegator='ui-conv')
    child('kid-done', 'sa-done', parent_session_id='ui-conv', delegator='ui-conv', end='compression')
    child('kid-done-2', 'sa-done', parent_session_id='kid-done', delegator='ui-conv', end='agent_close')
    child('kid-nested', 'sa-nested', parent_session_id='kid-done', delegator='kid-done', end='agent_close')
    child('kid-open', 'sa-open', parent_session_id='ui-conv', delegator='ui-conv')
    seed_session(store, 'other-conv', 'gui')
    child('kid-foreign', 'sa-done', parent_session_id='other-conv', delegator='other-conv', end='agent_close')
    seed_session(store, 'branch', 'gui', parent_session_id='ui-conv',
                 model_config={'_branched_from': 'ui-conv'})
    child('kid-branch', 'sa-branch', parent_session_id='branch', delegator='branch', end='agent_close')
    from persistence.authority.subagents import SubagentState, SubagentWrite
    store.coordination.put_subagent(subagent_id='sa-done', write=SubagentWrite(
        state=SubagentState.COMPLETED, pinned=False, stop_cause=None, owner_pid=0,
        owner_started_at=None, expires_at=None,
        document={'goal': 'ledger goal', 'model': 'ledger-model', 'outcome': 'completed',
                  'delegation_id': 'del-1', 'route': {'provider': 'openai-codex', 'model': 'resolved-model',
                                                       'reasoning_effort': 'high'}}), expected=None)


def test_roster_collapses_rotation_and_nests_children_newest_first(owner):
    from gateway.subagent_stored_roster import stored_child_rows

    _seed(owner.persistence)
    rows = stored_child_rows(owner.persistence, 'ui-conv')
    # Newest first (each child keyed by its root's start); the foreign and branch children never
    # enter, whatever subagent id they drew.
    assert [row['subagent_id'] for row in rows] == ['sa-open', 'sa-nested', 'sa-done', 'sa-live']
    done = next(row for row in rows if row['subagent_id'] == 'sa-done')
    # One row per child: the rotation collapsed onto the current segment, started at its root.
    assert done['child_session_id'] == 'kid-done-2'
    assert done['started_at'] == owner.persistence.sessions.get('kid-done').started_at
    assert done['ended_at'] is not None and done['status'] == 'completed'
    # The delegation ledger's record names the goal, model, delegation and outcome.
    assert done['goal'] == 'ledger goal' and done['model'] == 'ledger-model'
    assert done['route'] == {'provider': 'openai-codex', 'model': 'resolved-model', 'reasoning_effort': 'high'}
    assert done['delegation_id'] == 'del-1' and done['parent_id'] is None and done['depth'] == 0
    nested = next(row for row in rows if row['subagent_id'] == 'sa-nested')
    assert nested['parent_id'] == 'sa-done' and nested['depth'] == 1
    assert nested['child_session_id'] == 'kid-nested' and nested['status'] == 'completed'
    # Without a ledger record the stored segment speaks: an open child is still running.
    live = next(row for row in rows if row['subagent_id'] == 'sa-live')
    assert live['status'] == 'running' and live['ended_at'] is None
    open_child = next(row for row in rows if row['subagent_id'] == 'sa-open')
    assert open_child['status'] == 'running' and open_child['goal'] is None


def test_roster_is_bounded_and_empty_where_no_children_are_recorded(owner):
    from gateway.subagent_stored_roster import stored_child_rows

    _seed(owner.persistence)
    bounded = stored_child_rows(owner.persistence, 'ui-conv', limit=2)
    assert [row['subagent_id'] for row in bounded] == ['sa-open', 'sa-nested']
    assert stored_child_rows(owner.persistence, 'no-such-session') == []
    # Another conversation's children stay its own, even under a colliding subagent id.
    foreign = stored_child_rows(owner.persistence, 'other-conv')
    assert [row['subagent_id'] for row in foreign] == ['sa-done']
    assert foreign[0]['child_session_id'] == 'kid-foreign'


def test_live_roster_row_projects_the_resolved_route():
    from gateway import session_ancillary

    route = {'provider': 'openai-codex', 'model': 'resolved-model', 'reasoning_effort': 'high'}
    row = session_ancillary.subagent_row({
        'subagent_id': 'routed', 'agent': SimpleNamespace(session_id='child'), 'route': route,
    })
    assert row['route'] == route


@pytest.mark.asyncio
async def test_canonical_subagent_list_serves_the_stored_roster_without_live_repeats(owner, monkeypatch):
    from gateway import session_ancillary

    _seed(owner.persistence)
    live = SimpleNamespace(event_stream=SimpleNamespace(lock=threading.Lock()),
                           source=None, show_reasoning=True)
    owner.sessions['ui-conv'] = live
    records = [{'subagent_id': 'sa-live', 'agent': SimpleNamespace(session_id='kid-live')}]
    monkeypatch.setattr(session_ancillary, 'authorize', lambda *_a, **_k: None)
    monkeypatch.setattr(session_ancillary, '_require_current_route', lambda *_a, **_k: None)
    monkeypatch.setattr(session_ancillary, '_owner_objects', lambda *_a, **_k: (None, records))
    connection = SimpleNamespace(authority=owner)
    ref = SimpleNamespace(session_id='ui-conv', profile_id=owner.profile_id)
    result = await session_ancillary.handlers(connection)['subagent.list'](ref, {'session_id': 'ui-conv'})
    # The live child keeps its single live view; every other stored child is enumerated beside it.
    assert [row['subagent_id'] for row in result['subagents']] == ['sa-live']
    assert [row['subagent_id'] for row in result['stored']] == ['sa-open', 'sa-nested', 'sa-done']
    assert result['stored'][1]['parent_id'] == 'sa-done' and result['stored'][1]['depth'] == 1
    assert result['delegations'] == []
