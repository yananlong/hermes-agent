"""Busy-mode steer reaches the subagent the parent is blocked on (#112095).

A parent inside ``delegate_task`` drains its own steer queue only after the tool returns — i.e.
after the child finishes — so a steer that lands on the parent alone is never read by a looping
child. Every gateway steer entry point must fan the text out to ``_active_children`` and the ack
must say so:

- the platform busy path (``busy_steer_mode``, ``priority``, an explicit ``/steer``);
- the JSON-RPC ``session.steer`` / ``session.redirect`` pair (tests/gateway/
  test_canonical_steer_reaches_active_subagents.py);
- Desktop's queue-slot Steer (``prompt.steer_queued``);
- the TUI/Desktop slash ``/steer`` (``command.dispatch``);
- ``POST /v1/runs/{run_id}/steer`` (the OpenAI-compatible run API).

One body serves them all (``gateway/session_busy_controls.py::steer_active_children``), so its
edges are rules too: a child that closed steer acceptance takes nothing, and the parent's
background review / plugin session forks — which are not doing the user's task — take nothing.
"""

import asyncio
import threading

import pytest

from gateway.config import GatewayConfig, Platform
from gateway.platforms.event import MessageEvent, MessageType
from gateway.run import GatewayRunner
from gateway.session import SessionSource
from gateway.session_busy_controls import steer_active_children

class _Agent:
    def __init__(self, children=()):
        self.payload = None
        self._active_children = list(children)
        self._active_children_lock = threading.Lock()
        # The parent's slots a background review fork registers on (agent/background_review.py).
        self._background_review_agent = None
        self._background_review_lock = threading.Lock()

    def steer(self, text):
        self.payload = text
        return True

class _Child:
    """A running subagent: ``steer`` is its own user-message queue."""

    def __init__(self, fork_tag=None):
        self.steered = []
        self._delegate_id = 'child'
        self._prompt_cache_fork_tag = fork_tag  # set only on build_cache_parity_fork agents

    def steer(self, text):
        self.steered.append(text)
        return True

def _event(text="focus on rows 10-20"):
    source = SessionSource(platform=Platform.TELEGRAM, chat_id="c", user_id="u", chat_type="dm")
    return MessageEvent(text=text, message_type=MessageType.TEXT, source=source, message_id="m")

@pytest.mark.asyncio
@pytest.mark.parametrize("route", ["busy_steer_mode", "priority", "explicit_command"])
async def test_busy_steer_fans_out_to_active_subagents(route, tmp_path, monkeypatch):
    monkeypatch.setattr("gateway.run._hermes_home", tmp_path)
    runner = GatewayRunner(config=GatewayConfig())
    child_a, child_b = _Child(), _Child()
    parent = _Agent(children=[child_a, child_b])
    runner._session_state("key").turn.agent = parent
    event = _event("/steer focus on rows 10-20" if route == "explicit_command" else "focus on rows 10-20")

    if route == "busy_steer_mode":
        outcome = await runner._resolve_busy_steer_or_redirect(event, "key", "steer", parent)
        assert outcome.steered is True
    elif route == "priority":
        runner._hm_busy_steer(event, parent, "key")
    else:
        await runner._busy_steer_command(event, "key", event.source)

    assert parent.payload and parent.payload.endswith("focus on rows 10-20")
    # The looping child — the one actually doing the work — gets the same text, not just the parent.
    assert child_a.steered == [parent.payload]
    assert child_b.steered == [parent.payload]

@pytest.mark.asyncio
async def test_prompt_steer_queued_fans_out_to_active_subagents(tmp_path, monkeypatch):
    """Desktop's queue-slot Steer (``prompt.steer_queued``) is an accepted steer into the same run."""
    from tests.gateway.test_prompt_queued_controls import Turn, _call, _connection, interactive
    from tests.gateway.test_session_authority_cancel_settlement import _authority, _submit

    db, authority = _authority(tmp_path, monkeypatch)
    interactive(authority.persistence)
    turn = Turn(monkeypatch)
    child_a, child_b = _Child(), _Child()
    turn.agent._active_children = [child_a, child_b]
    turn.agent._active_children_lock = threading.Lock()
    with db:
        await _submit(authority, "running")
        await asyncio.wait_for(turn.claimed.wait(), 30)
        queued = await _submit(authority, "focus on rows 10-20")
        reply = await _call(_connection(authority), "prompt.steer_queued", admission_id=queued.admission_id)
        assert "error" not in reply, reply
        assert turn.agent.steers == ["focus on rows 10-20"]
        assert child_a.steered == ["focus on rows 10-20"]
        assert child_b.steered == ["focus on rows 10-20"]
        turn.release.set()
        await asyncio.wait_for(authority.sessions["s"].task, 30)

@pytest.mark.asyncio
async def test_run_api_steer_fans_out_to_active_subagents():
    """``POST /v1/runs/{run_id}/steer`` is the same accepted steer over the OpenAI-compatible API."""
    from aiohttp.test_utils import TestClient, TestServer
    from tests.gateway.test_api_server_runs import _claim_run, _create_runs_app, _make_adapter

    adapter = _make_adapter()
    parent = _Agent(children=[_Child(), _Child()])
    adapter._active_run_agents["run_1"] = parent
    adapter._set_run_status("run_1", "running")
    _claim_run(adapter, "run_1")

    async with TestClient(TestServer(_create_runs_app(adapter))) as cli:
        resp = await cli.post("/v1/runs/run_1/steer", json={"input": "focus on rows 10-20"})
        assert resp.status == 200, await resp.text()

    assert parent.payload == "focus on rows 10-20"
    assert [child.steered for child in parent._active_children] == [["focus on rows 10-20"]] * 2

def test_steer_slash_fans_out_to_active_subagents():
    """The TUI/Desktop slash ``/steer`` goes through ``command.dispatch`` into the same agent."""
    from tests.tui_gateway.test_tui_gateway_server import _session
    from tui_gateway import server

    parent = _Agent(children=[_Child(), _Child()])
    server._sessions["sid"] = _session(agent=parent, running=True)
    try:
        res = server._methods["command.dispatch"](
            "1", {"name": "steer", "arg": "focus on rows 10-20", "session_id": "sid"})
    finally:
        server._sessions.pop("sid", None)

    assert res["result"]["type"] == "exec", res
    assert parent.payload == "focus on rows 10-20"
    assert [child.steered for child in parent._active_children] == [["focus on rows 10-20"]] * 2

def test_a_child_that_closed_steer_acceptance_is_not_steered():
    """After a child's final drain (``_close_subagent_steering``) nothing will read a queued steer,
    and cleanup has not detached it from ``_active_children`` yet: the fan-out must skip it."""
    from agent.subagents import registry

    child = _Child()
    parent = _Agent(children=[child])
    registry._register_subagent({"subagent_id": "fanout-closed", "agent": child, "goal": "g"})
    try:
        assert registry.steer_acceptance(child) is True
        assert steer_active_children(parent, "while-live") == 1
        assert child.steered == ["while-live"]
        assert registry._close_subagent_steering("fanout-closed", child) is None
        assert child in parent._active_children, "cleanup has not detached it yet"

        assert steer_active_children(parent, "too-late") == 0
        assert child.steered == ["while-live"], "a closed child counted the text as accepted"
    finally:
        registry._active_subagents.pop("fanout-closed", None)

def test_a_review_fork_and_a_plugin_fork_do_not_get_the_user_correction():
    """``_active_children`` also carries the parent's background review fork and its plugin session
    forks: neither runs the user's task, so the user's correction is not theirs to read."""
    from agent.background_review import _track_review_fork
    from agent.plugin_session_fork import _track_child

    delegated, review, plugin = _Child(), _Child("review"), _Child("plugin_fork")
    parent = _Agent(children=[delegated])
    _track_review_fork(parent, review, register=True)
    _track_child(parent, plugin, register=True)
    try:
        assert steer_active_children(parent, "user correction") == 1
        assert delegated.steered == ["user correction"]
        assert review.steered == []
        assert plugin.steered == []
    finally:
        _track_review_fork(parent, review, register=False)
        _track_child(parent, plugin, register=False)
