"""``hermes byot`` must survive main()'s startup path before it bridges anything.

The subcommand's positional command list used to take the ``command`` dest, which main.py
reads as the top-level subcommand name. ``args.command in {None, "chat"}`` then raised
``TypeError: unhashable type: 'list'`` for every ``hermes byot`` invocation — bare or with
``-- cmd`` — so an external terminal could never register and the dashboard's BYOT selector
stayed empty. These tests pin the parser contract (dest is NOT ``command``), the handler's
argument forwarding, and that main's startup preparation runs on the parsed Namespace.
"""

import argparse
import sys
import types

import pytest


def _parsed(*argv):
    from hermes_cli.subcommands.byot import build_byot_parser

    parser = argparse.ArgumentParser()
    subparsers = parser.add_subparsers(dest="command")
    build_byot_parser(subparsers)

    return parser.parse_args(list(argv))


def _stub_startup(monkeypatch):
    """The discovery side-effects, not the code path that crashed."""
    from hermes_cli import main as main_mod

    monkeypatch.setitem(sys.modules, "hermes_cli.plugins", types.SimpleNamespace(
        discover_plugins=lambda: None, start_background_plugin_discovery=lambda: None))
    monkeypatch.setitem(sys.modules, "hermes_cli.config", types.SimpleNamespace(
        load_config=dict, read_raw_config=dict))
    monkeypatch.setitem(sys.modules, "agent.shell_hooks", types.SimpleNamespace(
        register_from_config=lambda *a, **k: None))
    monkeypatch.setitem(sys.modules, "agent.outbound_webhooks", types.SimpleNamespace(
        register_from_config=lambda *a, **k: None))
    from hermes_cli import mcp_startup

    monkeypatch.setattr(mcp_startup, "start_background_mcp_discovery", lambda **k: None)
    monkeypatch.setattr(main_mod, "_guard_noninteractive_user_config", lambda _a: None)

    return main_mod


@pytest.mark.parametrize("argv", [("byot",), ("byot", "--", "/bin/sh", "-c", "echo hi")])
def test_byot_keeps_the_toplevel_command_name_and_survives_startup(monkeypatch, argv):
    args = _parsed(*argv)

    # The dest main.py reads must stay the subcommand name; the terminal command
    # lives on its own attribute.
    assert args.command == "byot"
    assert getattr(args, "byot_command", None) is not None

    main_mod = _stub_startup(monkeypatch)
    main_mod._prepare_agent_startup(args)  # used to raise TypeError: unhashable type: 'list'


def test_byot_handler_forwards_the_command_it_was_given(monkeypatch):
    from hermes_cli import byot_bridge
    from hermes_cli.subcommands import byot as byot_mod

    seen = {}

    def fake_run(**kwargs):
        seen.update(kwargs)
        return 0

    monkeypatch.setattr(byot_bridge, "run_byot_bridge", fake_run)

    args = _parsed("byot", "--name", "iTerm", "--", "/bin/sh", "-c", "echo hi")
    assert args.func(args) == 0
    # argparse's REMAINDER keeps the leading separator; the bridge strips it.
    assert seen["command"] == ["--", "/bin/sh", "-c", "echo hi"]
    assert seen["name"] == "iTerm"


def test_bridge_strips_the_separator_before_spawning(monkeypatch):
    from hermes_cli import byot_bridge

    spawned = {}

    class FinishedRelay:
        def __init__(self, *args, **kwargs):
            pass

        def run(self):
            return 0

    def fake_spawn(command, cols, rows, env):
        spawned["command"] = command
        return object()

    monkeypatch.setattr(byot_bridge, "_register", lambda url, token, hello: (object(), "byot-id"))
    monkeypatch.setattr(byot_bridge, "_spawn_pty", fake_spawn)
    monkeypatch.setattr(byot_bridge, "_Relay", FinishedRelay)

    assert byot_bridge.run_byot_bridge(token="secret", command=["--", "/bin/sh"]) == 0
    assert spawned["command"] == ["/bin/sh"]


def test_bare_byot_forwards_no_command_so_the_bridge_uses_the_login_shell(monkeypatch):
    from hermes_cli import byot_bridge
    from hermes_cli.subcommands import byot as byot_mod

    seen = {}
    monkeypatch.setattr(
        byot_bridge, "run_byot_bridge",
        lambda **kwargs: seen.update(kwargs) or 0)

    args = _parsed("byot")
    assert args.func(args) == 0
    assert seen["command"] is None
