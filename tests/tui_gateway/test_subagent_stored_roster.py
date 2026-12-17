"""The legacy sidecar's ``subagent.list`` also enumerates the session's stored delegate children
(``stored`` rows), so a TUI parent that reconnected — or a renderer that reloaded — still names the
children it has already run. The roster itself is pinned by ``tests/gateway/test_subagent_stored_roster.py``.
"""

from types import SimpleNamespace
import threading

import pytest


@pytest.fixture
def runtime(monkeypatch, tmp_path):
    from agent.subagents import background as async_delegation, registry as delegate_tool_registry
    from tui_gateway import server

    transport = SimpleNamespace(write=lambda frame: True)
    home = tmp_path / 'profile'
    home.mkdir()
    owner = {"session_key": "parent", "history": [], "transport": transport,
             "profile_home": str(home), "agent": SimpleNamespace(session_id="durable-parent")}
    monkeypatch.setattr(server, "_sessions", {"ui-owner": owner})
    registries = (delegate_tool_registry._active_subagents, delegate_tool_registry._recent_subagents,
                  async_delegation._records)
    saved = [(reg, dict(reg)) for reg in registries]
    for reg in registries:
        reg.clear()

    def call(method, **params):
        """One RPC to completion: a pool-dispatched method writes its reply to the transport."""
        done = threading.Event()
        reply = {}
        orig_write = transport.write

        def capture(frame):
            if isinstance(frame, dict) and frame.get("id") == 1:
                reply["frame"] = frame
                done.set()
            return orig_write(frame)

        transport.write = capture
        try:
            resp = server.dispatch({"id": 1, "method": method,
                                    "params": {"session_id": "ui-owner", **params}}, transport=transport)
            if resp is not None:
                return resp
            assert done.wait(10), f"{method} did not write a response"
            return reply["frame"]
        finally:
            transport.write = orig_write

    yield owner, call
    for reg, snapshot in saved:
        reg.clear()
        reg.update(snapshot)


def _seed(owner):
    """The session's durable conversation and its stored children, in the session's own profile
    store: a finished child that rotated once, its nested worker, an open child, and another
    conversation's child under a colliding id."""
    from persistence_assembly import open_persistence, profile_scope
    from tests.fixtures.storage_seed import seed_session

    with open_persistence(profile_scope(home=owner["profile_home"]), eager=True) as store:
        seed_session(store, 'durable-parent', 'gui')
        for sid, sub, parent, delegator, cfg in [
            ('kid-done', 'sa-done', 'durable-parent', 'durable-parent', {}),
            ('kid-done-2', 'sa-done', 'kid-done', 'durable-parent', {}),
            ('kid-nested', 'sa-nested', 'kid-done', 'kid-done', {}),
            ('kid-open', 'sa-open', 'durable-parent', 'durable-parent', {}),
        ]:
            seed_session(store, sid, 'subagent', parent_session_id=parent,
                         model_config={'_delegate_from': delegator, '_subagent_id': sub, **cfg})
        store.sessions.end('kid-done', 'compression')
        store.sessions.end('kid-done-2', 'agent_close')
        store.sessions.end('kid-nested', 'agent_close')
        seed_session(store, 'other-conv', 'gui')
        seed_session(store, 'kid-foreign', 'subagent', parent_session_id='other-conv',
                     model_config={'_delegate_from': 'other-conv', '_subagent_id': 'sa-done'})


def test_legacy_list_names_stored_children_of_the_reconnected_session(runtime):
    _seed(runtime[0])
    result = runtime[1]("subagent.list")["result"]
    assert result["subagents"] == [] and result["delegations"] == []
    stored = {row["subagent_id"]: row for row in result["stored"]}
    # One row per child at its current segment; the colliding foreign child never leaks in.
    assert set(stored) == {"sa-done", "sa-nested", "sa-open"}
    assert stored["sa-done"]["child_session_id"] == "kid-done-2"
    assert stored["sa-done"]["status"] == "completed" and stored["sa-done"]["ended_at"] is not None
    assert stored["sa-nested"]["parent_id"] == "sa-done" and stored["sa-nested"]["depth"] == 1
    assert stored["sa-open"]["status"] == "running"
    assert all("goal" in row and "model" in row for row in stored.values())


def test_legacy_list_never_repeats_a_child_the_live_roster_still_shows(runtime):
    from agent.subagents.child_run import _register_child
    from agent.subagents.registry import _unregister_subagent

    owner, call = runtime
    _seed(owner)
    child = SimpleNamespace(_subagent_id="sa-open", _delegate_depth=1, session_id="kid-open", model="test")
    _register_child(child, None, "still running", owner_session_id="ui-owner",
                    owner_transport=owner["transport"], owner_session_record=owner)
    try:
        result = call("subagent.list")["result"]
        assert [row["subagent_id"] for row in result["subagents"]] == ["sa-open"]
        # The live row keeps the single live view; the stored roster drops the id.
        assert {row["subagent_id"] for row in result["stored"]} == {"sa-done", "sa-nested"}
    finally:
        _unregister_subagent("sa-open")


def test_legacy_list_degrades_to_no_rows_without_a_durable_conversation(runtime, monkeypatch):
    owner, call = runtime
    monkeypatch.setitem(owner, "agent", SimpleNamespace(session_id=""))
    assert call("subagent.list")["result"]["stored"] == []
