"""``subagent.list`` for a conversation whose session record was rebuilt while its children ran.

A background child outlives the turn that spawned it. While the parent is idle its live session
record can be rebuilt under the same conversation — a Desktop reconnect/resume, a renderer reload,
or the evicted cached agent (``agent: None``) — and the child keeps its frozen ``owner_session_id``
and its weakref to the agent that spawned it. The read-only roster must follow the CONVERSATION
(``owner_agent_session_id``), so the running child stays listed for any client attached to it;
control (steer / interrupt / tail) stays on the exact spawn generation.
"""

import threading
from types import SimpleNamespace

import pytest


@pytest.fixture
def runtime(monkeypatch):
    from agent.subagents import background as async_delegation, registry as delegate_tool_registry
    from tui_gateway import server

    transport = SimpleNamespace(write=lambda frame: True)
    owner = {"session_key": "parent", "resume_session_id": "parent", "history": [],
             "transport": transport, "agent": SimpleNamespace(session_id="parent", persistence=None)}
    monkeypatch.setattr(server, "_sessions", {"ui-owner": owner})
    # Empty the shared registries IN PLACE (agent.subagents.progress binds _active_subagents by
    # name at import, so rebinding the module attribute would fork the relay's view).
    registries = (delegate_tool_registry._active_subagents, delegate_tool_registry._recent_subagents,
                  async_delegation._records)
    saved = [(reg, dict(reg)) for reg in registries]
    for reg in registries:
        reg.clear()

    def call(method, *, via=transport, **params):
        done = threading.Event()
        reply = {}
        orig_write = via.write
        had_own_write = "write" in getattr(via, "__dict__", {})

        def capture(frame):
            if isinstance(frame, dict) and frame.get("id") == 1:
                reply["frame"] = frame
                done.set()
            return orig_write(frame)

        via.write = capture
        try:
            resp = server.dispatch({"id": 1, "method": method,
                                    "params": {"session_id": "ui-owner", **params}}, transport=via)
            if resp is not None:
                return resp
            assert done.wait(10), f"{method} did not write a response"
            return reply["frame"]
        finally:
            if had_own_write:
                via.write = orig_write
            else:
                del via.write

    yield server, owner, transport, call
    for reg, snapshot in saved:
        reg.clear()
        reg.update(snapshot)


def _register(subagent_id, *, owner_session_id, owner_transport, owner_session_record, parent_agent=None,
              depth=1):
    from agent.subagents.child_run import _register_child

    child = SimpleNamespace(_subagent_id=subagent_id, _delegate_depth=depth, model="test")
    _register_child(child, parent_agent, subagent_id, owner_session_id=owner_session_id,
                    owner_transport=owner_transport, owner_session_record=owner_session_record)
    return child


def test_a_running_child_stays_listed_after_its_parents_session_record_is_rebuilt(runtime):
    """The record a reconnect/resume/eviction leaves behind (same conversation and transport, no
    live agent) still lists the child that is still running, so the app's reconcile never drops a
    live row. Control stays refused: steer has no exact spawn generation any more."""
    from agent.subagents.registry import _unregister_subagent

    server, owner, transport, call = runtime
    _register("child", owner_session_id="ui-owner", owner_transport=transport, owner_session_record=owner,
              parent_agent=owner["agent"])
    try:
        assert [r["subagent_id"] for r in call("subagent.list")["result"]["subagents"]] == ["child"]

        # The parent went idle and its record was rebuilt: same conversation, no agent.
        server._sessions["ui-owner"] = rebuilt = {**owner, "agent": None}

        listed = call("subagent.list")["result"]["subagents"]
        assert [r["subagent_id"] for r in listed] == ["child"]
        assert listed[0]["status"] == "running"
        # Steering still needs the record that commissioned the child (the strict tier).
        steer = call("subagent.steer", subagent_id="child", text="go left")["result"]
        assert steer["status"] == "rejected", (steer, rebuilt)
    finally:
        _unregister_subagent("child")


def test_a_rebuilt_record_never_lists_another_conversations_child(runtime):
    """Following the durable owner does not weaken isolation: a child owned by a different stored
    conversation stays hidden from this one, rebuilt record or not."""
    from agent.subagents.registry import _unregister_subagent

    server, owner, transport, call = runtime
    _register("foreign", owner_session_id="ui-owner", owner_transport=transport,
              owner_session_record=owner, parent_agent=SimpleNamespace(session_id="other-conversation",
                                                                     persistence=None))
    try:
        server._sessions["ui-owner"] = {**owner, "agent": None}
        assert call("subagent.list")["result"]["subagents"] == []
    finally:
        _unregister_subagent("foreign")


def test_a_rebuilt_record_follows_the_resumed_conversation_id(runtime):
    """A record reopened under a fresh UI id still names its stored conversation: a child spawned
    under the stored id remains listed, while the pre-rebuild UI id alone decides nothing."""
    from agent.subagents.registry import _unregister_subagent

    server, owner, transport, call = runtime
    _register("child", owner_session_id="local-stored", owner_transport=transport,
              owner_session_record=owner, parent_agent=SimpleNamespace(session_id="local-stored",
                                                                     persistence=None))
    try:
        server._sessions["ui-owner"] = {**owner, "agent": None, "resume_session_id": "local-stored"}
        assert [r["subagent_id"] for r in call("subagent.list")["result"]["subagents"]] == ["child"]
    finally:
        _unregister_subagent("child")
