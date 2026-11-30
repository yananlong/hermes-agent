"""The foreign-store scope guard must admit the process's OWN launch profile while routed.

``check_owning_profile`` is the one place Claude/Mistral/Codex store resolution asks "may this task
read the owning profile's store?". Its purpose is to make a routed request for a FOREIGN profile
prove that profile's secret scope is bound. The process's own launch profile cannot carry that
proof: the gateway binds it UNSTAMPED on purpose (``bind_state(..., stamp_home=False)`` — the stamp
marks a foreign home), while the same process still reports ``serves_routed_profile()`` (the
desktop/serve backend hosts sibling profiles). Treating the unstamped bind as a refusal made
``session.foreign.status`` answer ``store.available: false`` / ``reason_code: profile_scope`` for
every agent on a live daemon whose stores were present and readable.

These tests pin the acceptance rule itself; ``tests/hermes_cli/test_codex_linked_threads.py`` pins
the same five cases for the Codex resolver, which shares the rule.
"""

from __future__ import annotations

from pathlib import Path

import pytest

from hermes_cli.foreign_linked_store import check_owning_profile, resolve_foreign_store


@pytest.fixture
def profile_homes(tmp_path, monkeypatch):
    """Two profile homes on disk; the process's launch home is the one named ``HERMES_HOME``."""
    launch = tmp_path / "launch"
    sibling = tmp_path / "profiles" / "work"
    launch.mkdir()
    sibling.mkdir(parents=True)
    monkeypatch.setattr("hermes_constants.get_routing_process_hermes_home", lambda: launch)
    return launch, sibling


def test_routed_launch_profile_resolves_with_an_unstamped_scope(profile_homes, monkeypatch):
    """The daemon's own profile: routed, unstamped launch bind, target == process launch home."""
    from agent.secret_scope import (
        reset_multiplex_context, reset_secret_scope, set_multiplex_context, set_secret_scope,
    )

    launch, _sibling = profile_homes
    monkeypatch.setenv("HERMES_HOME", str(launch))
    # No ``profile_home``: exactly what ``_profile_runtime_scope_tokens(None)`` binds for the launch
    # profile (``stamp_home=False``), so ``current_secret_scope_home()`` answers None.
    secret_token = set_secret_scope({})
    multiplex_token = set_multiplex_context(True)
    try:
        assert check_owning_profile(launch) == (launch, True)
        assert check_owning_profile() == (launch, True)
    finally:
        reset_multiplex_context(multiplex_token)
        reset_secret_scope(secret_token)


def test_routed_unstamped_scope_still_refuses_a_sibling_profile(profile_homes):
    """An unstamped scope speaks for the launch profile only; a sibling needs its own stamp."""
    from agent.secret_scope import (
        reset_multiplex_context, reset_secret_scope, set_multiplex_context, set_secret_scope,
    )
    from hermes_constants import reset_hermes_home_override, set_hermes_home_override

    _launch, sibling = profile_homes
    home_token = set_hermes_home_override(sibling)
    secret_token = set_secret_scope({})
    multiplex_token = set_multiplex_context(True)
    try:
        with pytest.raises(ValueError, match="no secret scope"):
            check_owning_profile(sibling)
    finally:
        reset_multiplex_context(multiplex_token)
        reset_secret_scope(secret_token)
        reset_hermes_home_override(home_token)


def test_routed_sibling_profile_resolves_with_its_own_stamped_scope(profile_homes):
    from agent.secret_scope import (
        reset_multiplex_context, reset_secret_scope, set_multiplex_context, set_secret_scope,
    )
    from hermes_constants import reset_hermes_home_override, set_hermes_home_override

    _launch, sibling = profile_homes
    home_token = set_hermes_home_override(sibling)
    secret_token = set_secret_scope({}, profile_home=str(sibling))
    multiplex_token = set_multiplex_context(True)
    try:
        assert check_owning_profile(sibling) == (sibling, True)
    finally:
        reset_multiplex_context(multiplex_token)
        reset_secret_scope(secret_token)
        reset_hermes_home_override(home_token)


def test_routed_scope_stamped_for_another_home_still_refuses(profile_homes):
    from agent.secret_scope import (
        reset_multiplex_context, reset_secret_scope, set_multiplex_context, set_secret_scope,
    )
    from hermes_constants import reset_hermes_home_override, set_hermes_home_override

    launch, sibling = profile_homes
    home_token = set_hermes_home_override(sibling)
    secret_token = set_secret_scope({}, profile_home=str(launch))
    multiplex_token = set_multiplex_context(True)
    try:
        with pytest.raises(ValueError, match="no secret scope"):
            check_owning_profile(sibling)
    finally:
        reset_multiplex_context(multiplex_token)
        reset_secret_scope(secret_token)
        reset_hermes_home_override(home_token)


def test_single_profile_process_needs_no_scope_proof(profile_homes, monkeypatch):
    from agent.secret_scope import reset_secret_scope, set_secret_scope

    launch, _sibling = profile_homes
    monkeypatch.setenv("HERMES_HOME", str(launch))
    secret_token = set_secret_scope({})
    try:
        assert check_owning_profile(launch) == (launch, False)
    finally:
        reset_secret_scope(secret_token)


def test_a_mirrored_hermes_home_is_not_the_launch_profile(tmp_path, monkeypatch):
    """A host that mirrors the served profile into ``HERMES_HOME`` pins its own home.

    The launch identity for this decision is ``get_routing_process_hermes_home`` (the pin), not the
    live env var: reading the mirror would make the SIBLING look like the launch profile and let
    an unstamped bind open a foreign profile's store — the hole the guard exists to close.
    """
    from agent.secret_scope import (
        reset_multiplex_context, reset_secret_scope, set_multiplex_context, set_secret_scope,
    )
    from hermes_constants import (
        pin_process_hermes_home, reset_hermes_home_override, set_hermes_home_override,
    )

    launch = tmp_path / "launch"
    sibling = tmp_path / "profiles" / "work"
    launch.mkdir()
    sibling.mkdir(parents=True)
    pin_process_hermes_home(launch)
    monkeypatch.setattr("hermes_constants.get_process_hermes_home", lambda: sibling)  # the mirror
    home_token = set_hermes_home_override(sibling)
    secret_token = set_secret_scope({})
    multiplex_token = set_multiplex_context(True)
    try:
        with pytest.raises(ValueError, match="no secret scope"):
            check_owning_profile(sibling)
    finally:
        reset_multiplex_context(multiplex_token)
        reset_secret_scope(secret_token)
        reset_hermes_home_override(home_token)
        pin_process_hermes_home(None)


def test_launch_store_resolution_uses_the_acceptance_rule(profile_homes, monkeypatch):
    """The guard is wired into the resolver the Claude/Mistral readers call, not just exported."""
    from agent.secret_scope import (
        reset_multiplex_context, reset_secret_scope, set_multiplex_context, set_secret_scope,
    )

    launch, _sibling = profile_homes
    store = launch / "claude-projects"
    (store / "projects").mkdir(parents=True)
    monkeypatch.setenv("HERMES_HOME", str(launch))
    secret_token = set_secret_scope({"CLAUDE_CONFIG_DIR": str(store)})
    multiplex_token = set_multiplex_context(True)
    try:
        assert resolve_foreign_store(
            "CLAUDE_CONFIG_DIR", (".claude",), "projects", launch) == Path(store / "projects").resolve()
    finally:
        reset_multiplex_context(multiplex_token)
        reset_secret_scope(secret_token)
