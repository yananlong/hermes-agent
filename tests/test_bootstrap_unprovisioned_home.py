"""A store launcher started against a home nothing was provisioned for must name the command
that provisions it, not die on the first application import.

``hermes --help`` is a metadata flag: ``venv_sync.prepare_launch`` deliberately skips the
dependency sync for it, so the bootstrap's activation is the only gate before
``hermes_cli.main`` imports ``hermes_yaml`` -> ``ruamel``. A store Python owns none of those
packages, and the store the active home resolves can differ from the one the launcher execs.
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
from pathlib import Path

REPO = Path(__file__).resolve().parents[1]


def _store_python_fixture(tmp_path: Path) -> Path:
    """A store layout whose recorded ``python`` entry is *this* interpreter."""
    store = tmp_path / "tools"
    entry = store / "python-3.14-test"
    entry.mkdir(parents=True)
    (store / "facts.json").write_text(
        json.dumps({"packages": {"python": {"entry": entry.name}}}), encoding="utf-8")
    return entry


def _bootstrap(argv: list[str], store_entry: Path, home: Path) -> subprocess.CompletedProcess:
    program = "\n".join([
        "import sys",
        f"sys.prefix = sys.base_prefix = {str(store_entry)!r}",
        f"sys.argv = ['hermes', *{argv!r}]",
        f"sys.path.insert(0, {str(REPO)!r})",
        "import hermes_bootstrap",
        "print('bootstrap-ready')",
    ])
    return subprocess.run([sys.executable, "-I", "-c", program], cwd=str(REPO),
                          env={**os.environ, "HERMES_HOME": str(home)},
                          capture_output=True, text=True, timeout=60, check=False)


def test_unprovisioned_home_names_the_command_that_provisions_it(tmp_path):
    entry = _store_python_fixture(tmp_path)
    result = _bootstrap(["--help"], entry, tmp_path / "fresh-home")

    assert result.returncode == 1, result.stdout + result.stderr
    assert "no dependency environment is committed" in result.stderr
    assert "hermes pm install" in result.stderr
    assert "bootstrap-ready" not in result.stdout
    assert "Traceback" not in result.stderr


def test_pm_stays_reachable_on_an_unprovisioned_home(tmp_path):
    """The remedy the refusal names has to run: PM is dispatched before application imports."""
    entry = _store_python_fixture(tmp_path)
    result = _bootstrap(["pm", "install", "--help"], entry, tmp_path / "fresh-home")

    assert result.returncode == 0, result.stderr
    assert result.stdout.strip() == "bootstrap-ready"
