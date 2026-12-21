"""Route fields a delegation backend returns: ``service_tier`` is checked like ``/fast`` and survives child
construction, an unknown ``reasoning_effort`` refuses that task, and a backend-routed result reports what the
child actually ran on. Real ``delegate_task``, real credential resolution and tier gates; only the child's
construction and run are stubbed where a test reads what they were handed.

Tier behaviour ported from #140614 (per-task speed tiers, unsupportedpastels).
"""

import json
import threading
import time
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

import pytest

from agent.delegation_provider import DelegationProvider

CODEX = {"base_url": "https://chatgpt.com/backend-api/codex", "api_key": "codex-key", "model": "gpt-6-astra"}
LOCAL = {"base_url": "http://127.0.0.1:8080/v1", "api_key": "k", "model": "qwen3-local"}


class _Backend(DelegationProvider):
    """Answers task ``index`` with ``routes[index]``."""

    def __init__(self, routes):
        self.routes = routes

    @property
    def name(self):
        return "route-fields"

    def route_task(self, task, config):
        route = self.routes[task["index"]]
        return dict(config) if route is None else dict(route)


def _parent(request_overrides=None):
    parent = MagicMock()
    parent.base_url, parent.api_key, parent.provider = "https://openrouter.ai/api/v1", "parent-key", "openrouter"
    parent.api_mode, parent.model, parent.platform = "chat_completions", "anthropic/claude-sonnet-4", "cli"
    parent.request_overrides = request_overrides or {}
    parent.reasoning_config = {"enabled": True, "effort": "medium"}
    parent.providers_allowed = parent.providers_ignored = parent.providers_order = parent.provider_sort = None
    parent._session_db, parent._delegate_depth, parent._active_children = None, 0, []
    parent._active_children_lock = threading.Lock()
    parent._print_fn = parent.tool_progress_callback = parent.thinking_callback = None
    return parent


def _construct(**kwargs):
    child = MagicMock()
    child.request_overrides = dict(kwargs.get("request_overrides") or {})
    child.provider, child.model = kwargs.get("provider"), kwargs.get("model")
    child.reasoning_config, child.service_tier = kwargs.get("reasoning_config"), kwargs.get("service_tier")
    return child


def _spawn(routes, *, cfg=None, parent=None, construct=_construct, provider=None):
    """``(tool result, [AIAgent kwargs], [built children])`` for one task per route."""
    batches = []
    with (
        patch("agent.subagents.config._load_config", return_value=cfg or {}),
        patch("agent.subagents.routes._active_provider", return_value=provider or _Backend(routes)),
        patch("run_agent.AIAgent", side_effect=construct) as agent,
        patch("agent.subagents.spawn._run_batch",
              side_effect=lambda batch, background: batches.append(batch) or json.dumps(
                  {"status": "built", **({"refused": batch.refused} if batch.refused else {})})),
    ):
        from agent.subagents.spawn import delegate_task
        result = json.loads(delegate_task(tasks=[{"goal": f"task number {i}"} for i in range(len(routes))],
                                          parent_agent=parent or _parent()))
    children = [c for _, _, c in batches[0].children] if batches else []
    return result, [call.kwargs for call in agent.call_args_list], children


def test_route_tier_reaches_the_child_and_its_sibling_keeps_the_default():
    result, (fast, plain), _ = _spawn([{**CODEX, "service_tier": "fast"}, None])
    assert result == {"status": "built"}
    assert fast["request_overrides"]["service_tier"] == "priority" and fast["service_tier"] == "priority"
    assert "service_tier" not in plain["request_overrides"] and plain.get("service_tier") is None


@pytest.mark.parametrize("route, needle", [
    ({**LOCAL, "service_tier": "fast"}, "not available"),  # a local route has no fast tier: never a silent normal
    ({**CODEX, "service_tier": "turbo"}, "turbo"),
    ({**CODEX, "service_tier": "auto"}, "auto"),  # bounded windows are per user turn, meaningless for a child
])
def test_a_tier_the_route_does_not_offer_refuses_that_task_and_its_sibling_runs(route, needle):
    from agent.subagents.live_log import _manifest_path

    result, built, (sibling,) = _spawn([route, None])
    (refused,) = result["refused"]
    assert refused["task_index"] == 0 and needle in refused["error"] and len(built) == 1
    # Before the sibling runs (async units never carry it), the batch manifest already shows the refusal.
    manifest = json.loads(_manifest_path(sibling._delegation_id, None).read_text(encoding="utf-8"))
    assert [t["status"] for t in manifest["tasks"]] == ["error", "running"] and "completed" not in manifest


@pytest.mark.parametrize("account_offers, expected", [(False, None), (True, "ultrafast"), (None, "ultrafast")])
def test_ultrafast_follows_the_codex_account_like_the_fast_command(account_offers, expected):
    """The Codex backend serves another tier to a plan without ultrafast; refuse unless the account lists it."""
    with patch("agent.codex_service_tiers.codex_account_offers_tier", return_value=account_offers):
        result, built, _ = _spawn([{**CODEX, "model": "gpt-6.1-sol", "service_tier": "ultrafast"}])
    if expected is None:
        assert "not available" in result["error"] and built == []
    else:
        assert built[0]["request_overrides"]["service_tier"] == expected


def test_ultrafast_is_checked_against_the_routes_own_account():
    """A backend's Codex route may carry another account's key: the ultrafast entitlement is read for that key,
    never the profile's stored login."""
    seen = []

    def offers(model, tier, *, base_url=None, access_token=None):
        seen.append(access_token)
        return access_token == "routed-account-key"

    with patch("agent.codex_service_tiers.codex_account_offers_tier", side_effect=offers):
        result, built, _ = _spawn([{**CODEX, "api_key": "routed-account-key", "model": "gpt-6.1-sol",
                                    "service_tier": "ultrafast"}])
    assert seen == ["routed-account-key"]
    assert result == {"status": "built"} and built[0]["request_overrides"]["service_tier"] == "ultrafast"


def test_route_tier_survives_a_provider_extra_body_merged_at_construction():
    """Child setup can merge a custom provider's extra_body (carrying its own tier) after the route's overrides."""
    def construct(**kwargs):
        child = _construct(**kwargs)
        child.request_overrides = {**child.request_overrides, "extra_body": {"service_tier": "priority", "x": 1}}
        return child

    parent = _parent(request_overrides={"service_tier": "priority"})
    _, _, (child,) = _spawn([{**CODEX, "service_tier": "normal"}], parent=parent, construct=construct)
    assert child.request_overrides == {"extra_body": {"x": 1}}
    assert parent.request_overrides == {"service_tier": "priority"}  # the parent is untouched


def test_default_backend_never_reads_a_tier_from_the_delegation_section():
    """``service_tier`` is not a delegation-section key: the default route stays exactly today's."""
    from agent.delegation_registry import get_active_provider
    result, (child,), _ = _spawn([None], cfg={**CODEX, "service_tier": "fast"}, provider=get_active_provider({}))
    assert result == {"status": "built"}
    assert child.get("service_tier") is None and "service_tier" not in child["request_overrides"]


def test_unknown_route_reasoning_effort_refuses_the_task_never_the_parents_level():
    result, built, _ = _spawn([{**LOCAL, "reasoning_effort": "hgih"}, None])
    (refused,) = result["refused"]
    assert "hgih" in refused["error"] and "xhigh" in refused["error"] and len(built) == 1


def test_the_delegation_sections_own_effort_keeps_its_warn_and_inherit_rule():
    """A backend that falls back to ``dict(config)`` carries the config's value; config behaviour is unchanged."""
    result, (child,), _ = _spawn([None], cfg={"reasoning_effort": "hgih"})
    assert result == {"status": "built"} and child["reasoning_config"] == {"enabled": True, "effort": "medium"}


def test_labelled_route_result_reports_what_the_child_ran_on():
    from agent.subagents.child_run import _SchemaOutcome, _build_result_entry, _fabricated_entry

    _, _, (deep, local) = _spawn([{**CODEX, "reasoning_effort": "high", "service_tier": "fast", "label": "deep"},
                                  {**LOCAL, "reasoning_effort": "none", "label": "local"}])
    entry = _build_result_entry(deep, {"final_response": "ok", "completed": True}, 0, 1.0,
                                _SchemaOutcome(None, None, [], 0))
    assert entry["route"] == {"backend": "route-fields", "label": "deep", "provider": "openai-codex",
                              "model": "gpt-6-astra", "reasoning_effort": "high", "service_tier": "fast"}
    assert _fabricated_entry(1, "error", "boom", local)["route"] == {
        "backend": "route-fields", "label": "local", "provider": "custom", "model": "qwen3-local",
        "reasoning_effort": "none", "service_tier": "normal"}


def test_live_completion_relay_carries_the_resolved_route():
    from agent.subagents.child_run import _register_child
    from agent.subagents.progress import _build_child_progress_callback
    from agent.subagents.registry import _unregister_subagent

    parent = _parent()
    parent._delegate_spinner = None
    parent.tool_progress_callback = MagicMock()
    session_ref = {}
    child = MagicMock()
    child._subagent_id = "routed-live"
    child._delegate_depth = 1
    child._delegate_route = {"backend": "route-fields", "label": "deep"}
    child._progress_identity_ref = session_ref
    child._parent_session_id = None
    child.session_id = "child-live"
    child.model = "resolved-model"
    child.provider = "openai-codex"
    child.reasoning_config = {"enabled": True, "effort": "high"}
    relay = _build_child_progress_callback(0, "routed task", parent, 1, subagent_id="routed-live",
                                           model="requested-model", session_ref=session_ref)
    _register_child(child, parent, "routed task", owner_session_id=None, owner_transport=None, owner_session_record=None)
    try:
        assert relay is not None
        relay("subagent.complete", status="completed")
        kwargs = parent.tool_progress_callback.call_args.kwargs
        assert kwargs["route"]["provider"] == "openai-codex"
        assert kwargs["route"]["model"] == "resolved-model"
        assert kwargs["route"]["reasoning_effort"] == "high"
    finally:
        _unregister_subagent("routed-live")


def test_durable_start_spec_keeps_the_resolved_route_for_stored_rosters():
    from agent.subagents.resumable import _spec

    child = MagicMock()
    child._delegate_resume = {"goal": "routed", "context": None, "toolsets": [], "endpoint": ("p", "d")}
    child.session_id = "child-stored"
    child._delegate_route = {"backend": "route-fields", "label": "deep"}
    child.model = "resolved-model"
    child.provider = "openai-codex"
    child.reasoning_config = {"enabled": True, "effort": "high"}

    spec = _spec(child)
    assert spec is not None and spec["route"] is not None
    assert spec["route"]["reasoning_effort"] == "high"
    assert spec["route"]["model"] == "resolved-model"


def test_durable_stop_record_keeps_the_final_resolved_route():
    from agent.subagents.resumable import _stopped

    route = {"provider": "openai-codex", "model": "resolved-model", "reasoning_effort": "high"}
    document, _columns = _stopped({}, {"status": "completed", "route": route}, None, cwd=None, pins=[])
    assert document["route"] == route


def test_every_backend_routed_result_names_its_backend_and_the_default_keeps_its_shape():
    """An unlabelled backend route still reports its backend and what ran; the default backend's children leave the
    result entry exactly as before."""
    from agent.delegation_registry import get_active_provider
    from agent.subagents.child_run import _SchemaOutcome, _build_result_entry

    def entry_of(child):
        return _build_result_entry(child, {"final_response": "ok", "completed": True}, 0, 1.0,
                                   _SchemaOutcome(None, None, [], 0))

    _, _, (routed,) = _spawn([{**LOCAL, "reasoning_effort": "high"}])
    assert entry_of(routed)["route"] == {"backend": "route-fields", "provider": "custom", "model": "qwen3-local",
                                         "reasoning_effort": "high", "service_tier": "normal"}
    _, _, (plain,) = _spawn([None], cfg=LOCAL, provider=get_active_provider({}))
    assert "route" not in entry_of(plain)


def test_an_inherited_fast_tier_is_reported_as_what_ran():
    """An empty backend route inherits the parent's request settings, fast tier included: the report says fast."""
    from agent.subagents.child_run import _SchemaOutcome, _build_result_entry

    _, _, (child,) = _spawn([{"label": "inherit"}], parent=_parent(request_overrides={"service_tier": "priority"}))
    entry = _build_result_entry(child, {"final_response": "ok", "completed": True}, 0, 1.0,
                                _SchemaOutcome(None, None, [], 0))
    assert entry["route"]["service_tier"] == "fast"


@pytest.mark.parametrize("failure", [False, True], ids=["completion", "failure"])
def test_final_fallback_identity_reaches_live_and_stored_projections(failure):
    from agent.subagents.child_run import (
        _ChildRun,
        _SchemaOutcome,
        _build_result_entry,
        _fabricated_entry,
        _register_child,
        _route_report,
    )
    from agent.subagents.progress import _build_child_progress_callback
    from agent.subagents.registry import _unregister_subagent, list_active_subagents

    parent = SimpleNamespace(
        _delegate_spinner=None,
        _active_children=[],
        _active_children_lock=threading.Lock(),
        session_id="parent-session",
        tool_progress_callback=MagicMock(),
    )
    session_ref = {}
    child = SimpleNamespace(
        _subagent_id="fallback-child",
        _delegate_depth=1,
        _delegate_route={"backend": "route-fields", "label": "initial"},
        _parent_session_id=None,
        _progress_identity_ref=session_ref,
        session_id="child-session",
        model="model-a",
        provider="provider-a",
        reasoning_config={"enabled": True, "effort": "low"},
        service_tier=None,
        request_overrides={},
    )
    _register_child(child, parent, "fallback task", owner_session_id=None, owner_transport=None, owner_session_record=None)
    relay = _build_child_progress_callback(
        0,
        "fallback task",
        parent,
        1,
        subagent_id="fallback-child",
        model="requested-model",
        session_ref=session_ref,
    )
    run = _ChildRun(child, parent, 0, "fallback task", "fallback-child", relay)
    run.child_task_id = "fallback-child-task"
    run.wall_start = time.time()

    try:
        initial = next(row for row in list_active_subagents() if row["subagent_id"] == "fallback-child")
        assert initial["model"] == "model-a"
        assert initial["route"]["model"] == "model-a"

        child.provider = "provider-b"
        child.model = "model-b"
        child.reasoning_config = {"enabled": True, "effort": "high"}
        child._fallback_activated = True
        if failure:
            entry = _fabricated_entry(0, "error", "boom", child, 1.0)
            run.finish_failed(entry, None, preview="boom", summary="boom", status="failed")
        else:
            result = {"final_response": "done", "completed": True}
            entry = _build_result_entry(child, result, 0, 1.0, _SchemaOutcome(None, None, [], 0))
            run.emit_complete(result, entry, 1.0)
        run.settle(entry)

        kwargs = parent.tool_progress_callback.call_args.kwargs
        live = next(row for row in list_active_subagents() if row["subagent_id"] == "fallback-child")
        final_entry = run.final_entry
        assert final_entry is not None
        assert {
            "completion_model": kwargs.get("model"),
            "completion_route": (kwargs.get("route") or {}).get("model"),
            "live_model": live.get("model"),
            "live_route": (live.get("route") or {}).get("model"),
            "progress_route": (session_ref.get("route") or {}).get("model"),
            "stored_model": final_entry.get("model"),
            "stored_route": (final_entry.get("route") or {}).get("model"),
        } == {
            "completion_model": "model-b",
            "completion_route": "model-b",
            "live_model": "model-b",
            "live_route": "model-b",
            "progress_route": "model-b",
            "stored_model": "model-b",
            "stored_route": "model-b",
        }
        assert _route_report(child)["model"] == "model-b"
    finally:
        _unregister_subagent("fallback-child")


class _AwaitIdentityChild:
    """A stub child used only to exercise the real await_child failure paths."""

    def __init__(self, mode: str) -> None:
        self.mode = mode
        self.tool_progress_callback = None
        self._subagent_id = None
        self._delegate_route = {"backend": "route-fields", "label": "initial"}
        self._delegate_depth = 1
        self._parent_session_id = None
        self._progress_identity_ref = {}
        self._delegate_saved_tool_names = []
        self._credential_pool = None
        self.session_id = "child-session"
        self.model = "model-b"
        self.provider = "provider-b"
        self.reasoning_config = {"enabled": True, "effort": "high"}
        self.service_tier = None
        self.request_overrides = {}
        self._activity_ts = time.time()
        self.interrupted = threading.Event()
        self.finished = threading.Event()
        self.release = threading.Event()

    def get_activity_summary(self):
        return {
            "api_call_count": 1,
            "current_tool": None,
            "last_activity_ts": self._activity_ts,
            "max_iterations": 5,
        }

    def run_conversation(self, **_kwargs):
        try:
            if self.mode == "exception":
                raise RuntimeError("await identity boom")
            self.release.wait()
            return {"final_response": "late", "completed": True, "api_calls": 1, "messages": []}
        finally:
            self.finished.set()

    def hard_interrupt(self, *_args, **_kwargs):
        self.interrupted.set()

    def close(self):
        return None


@pytest.mark.parametrize("mode", ["timeout", "exception"], ids=["timeout", "exception"])
def test_real_await_child_failure_keeps_final_identity_in_entry_and_stopped_record(monkeypatch, mode):
    from agent.subagents.child_run import _ChildRun
    from agent.subagents.resumable import _stopped

    child = _AwaitIdentityChild(mode)
    callback = MagicMock()
    parent = SimpleNamespace(
        _active_children=[],
        _active_children_lock=threading.Lock(),
        session_id="parent-session",
        tool_progress_callback=callback,
    )
    run = _ChildRun(child, parent, 0, "await identity", None, callback)
    run.child_task_id = "await-identity-task"
    run.wall_start = time.time()
    monkeypatch.setattr(
        "agent.subagents.child_run._get_child_timeout",
        lambda: 0.02 if mode == "timeout" else None,
    )

    try:
        result, failure, _close_deferred = run.await_child()
        assert result is None and failure is not None
        run.settle(failure)
        assert run.final_entry is failure

        live = callback.call_args.kwargs
        route_a = {"provider": "provider-a", "model": "model-a", "reasoning_effort": "low"}
        stopped, _columns = _stopped({"model": "model-a", "route": route_a}, failure, None, cwd=None, pins=[])
        final_route = failure.get("route") or {}
        stopped_route = stopped.get("route") or {}
        assert {
            "live_model": live.get("model"),
            "live_route_model": (live.get("route") or {}).get("model"),
            "final_model": failure.get("model"),
            "final_route_model": final_route.get("model"),
            "final_provider": final_route.get("provider"),
            "final_effort": final_route.get("reasoning_effort"),
            "stopped_model": stopped.get("model"),
            "stopped_route_model": stopped_route.get("model"),
            "stopped_provider": stopped_route.get("provider"),
            "stopped_effort": stopped_route.get("reasoning_effort"),
        } == {
            "live_model": "model-b",
            "live_route_model": "model-b",
            "final_model": "model-b",
            "final_route_model": "model-b",
            "final_provider": "provider-b",
            "final_effort": "high",
            "stopped_model": "model-b",
            "stopped_route_model": "model-b",
            "stopped_provider": "provider-b",
            "stopped_effort": "high",
        }
    finally:
        child.release.set()
        child.finished.wait(1)
