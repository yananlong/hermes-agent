from __future__ import annotations

import contextlib
import importlib
import importlib.util
import os
import shutil
import sys
import tempfile
import threading
import types
import unittest
from pathlib import Path
from unittest.mock import patch


PLUGIN = Path(__file__).resolve().parents[1]
if not (PLUGIN / "vibe3_acp.py").is_file():
    PLUGIN = PLUGIN / "plugins/model-providers/mistral-vibe-acp"
PACKAGE = "mistral_vibe_acp_glm54_route_test"
package = types.ModuleType(PACKAGE)
package.__path__ = [str(PLUGIN)]
sys.modules[PACKAGE] = package
client_module = importlib.import_module(f"{PACKAGE}.client")
VibeACPClient = client_module.VibeACPClient
CallState = client_module._CallState
LiveStream = importlib.import_module(f"{PACKAGE}.live_stream").LiveStream


class FakeProcess:
    def __init__(self) -> None:
        self.stdin = object()
        self.stdout = object()
        self.stderr = object()
        self.terminated = False
        self.waited = False

    def terminate(self) -> None:
        self.terminated = True

    def wait(self, timeout: float | None = None) -> int:
        self.waited = True
        return 0

    def kill(self) -> None:
        self.terminated = True


def make_client(cwd: Path) -> VibeACPClient:
    client = object.__new__(VibeACPClient)
    client._acp_command = str(PLUGIN / "vibe-acp-local")
    client._acp_args = []
    client._acp_cwd = str(cwd)
    client._active_processes = set()
    client._active_process_lock = threading.Lock()
    client.is_closed = True
    client._spawn_state = threading.local()
    return client


class RequestLocalRouteTests(unittest.TestCase):
    def setUp(self) -> None:
        self.temp = tempfile.TemporaryDirectory(prefix="vibe-route-test-")
        self.root = Path(self.temp.name)
        self.hermes_home = self.root / "hermes"
        self.hermes_home.mkdir(mode=0o700)
        self.api_home = self.hermes_home / "plugin-data" / "mistral-vibe-api-acp"
        self.api_home.mkdir(parents=True, mode=0o700)
        (self.api_home / "config.toml").write_text('active_model = "zai-glm-5-4"\n', encoding="utf-8")
        (self.api_home / "trusted_folders.toml").write_text("", encoding="utf-8")
        os.chmod(self.api_home / "config.toml", 0o600)
        os.chmod(self.api_home / "trusted_folders.toml", 0o600)
        os.chmod(self.api_home, 0o700)
        self.vibe_home = self.root / "normal-vibe"
        self.vibe_home.mkdir(mode=0o700)
        self.cwd = self.root / "cwd"
        self.cwd.mkdir(mode=0o700)
        self.client = make_client(self.cwd)
        self.records: list[dict[str, object]] = []
        self.records_lock = threading.Lock()

        def fake_popen(args, **kwargs):
            proc = FakeProcess()
            with self.records_lock:
                self.records.append({"args": args, **kwargs, "process": proc})
            return proc

        self.popen_patch = patch.object(client_module.subprocess, "Popen", fake_popen)
        self.popen_patch.start()
        self.env_patch = patch.dict(os.environ, {
            "HERMES_HOME": str(self.hermes_home),
            "VIBE_HOME": str(self.vibe_home),
            "MISTRAL_API_KEY": "must-not-leak",
        })
        self.env_patch.start()

    def tearDown(self) -> None:
        self.client.close()
        self.popen_patch.stop()
        self.env_patch.stop()
        self.temp.cleanup()

    def _call(self, model: str, *, barrier: threading.Barrier | None = None, nest: bool = False):
        @contextlib.contextmanager
        def fake_session(timeout_seconds, *, allow_file_requests=True):
            if barrier is not None:
                barrier.wait(timeout=5)
            proc = self.client._spawn()
            session = {
                "sessionId": f"session-{threading.current_thread().name}",
                "configOptions": [{
                    "id": "model", "category": "model", "currentValue": "mistral-large-4-0",
                    "options": [
                        {"value": "mistral-large-4-0"},
                        {"value": "zai-glm-5-4"},
                    ],
                }],
            }

            def request(method, payload, **kwargs):
                if method == "session/set_config_option":
                    session["configOptions"][0]["currentValue"] = payload["value"]
                    return {"configOptions": session["configOptions"]}
                if method == client_module._METHOD:
                    if nest and model == "mistral-large-4-0":
                        self._call("zai-glm-5-4")
                        restored = self.client._spawn()
                        self.client._release_process(restored)
                    return {"model": session["configOptions"][0]["currentValue"], "completion": {}}
                return {}

            try:
                yield session, request
            finally:
                self.client._release_process(proc)

        self.client._session = fake_session
        return self.client._complete(
            requested_model=model,
            messages=[{"role": "user", "content": "route probe"}],
            tools=None,
            tool_choice=None,
            reasoning_effort=None,
            temperature=None,
            max_tokens=None,
            timeout_seconds=2,
            stream=None,
        )

    def test_concurrent_model_routes_do_not_cross_contaminate(self) -> None:
        barrier = threading.Barrier(2)
        errors: list[BaseException] = []

        def run(model: str) -> None:
            try:
                self._call(model, barrier=barrier)
            except BaseException as exc:
                errors.append(exc)

        threads = [
            threading.Thread(target=run, args=("mistral-large-4-0",), name="vibe-subscription"),
            threading.Thread(target=run, args=("zai-glm-5-4",), name="glm54-api"),
        ]
        with patch.object(client_module, "_response_from_wire", side_effect=lambda result, model: model):
            for thread in threads:
                thread.start()
            for thread in threads:
                thread.join(timeout=10)
        self.assertFalse(any(thread.is_alive() for thread in threads), "concurrent route test hung")
        self.assertEqual(errors, [])
        homes = [row["env"]["VIBE_HOME"] for row in self.records]
        self.assertIn(str(self.api_home.resolve()), homes)
        self.assertIn(str(self.vibe_home.resolve()), homes)
        glm = next(row for row in self.records if row["env"]["VIBE_HOME"] == str(self.api_home.resolve()))
        ordinary = next(row for row in self.records if row["env"]["VIBE_HOME"] == str(self.vibe_home.resolve()))
        self.assertEqual(Path(glm["args"][0]).name, "vibe-api-acp-local")
        self.assertEqual(glm["env"].get("HERMES_VIBE_API_KEY_ROUTE"), "glm54")
        self.assertEqual(Path(ordinary["args"][0]).name, "vibe-acp-local")
        self.assertNotIn("HERMES_VIBE_API_KEY_ROUTE", ordinary["env"])
        self.assertNotIn("MISTRAL_API_KEY", glm["env"])
        self.assertNotIn("MISTRAL_API_KEY", ordinary["env"])
        self.assertEqual(os.environ.get("MISTRAL_API_KEY"), "must-not-leak")

    def test_bound_profile_home_overrides_process_home_for_glm_route(self) -> None:
        import hermes_constants

        bound_home = self.root / "bound-profile"
        bound_vibe_home = bound_home / "plugin-data" / "mistral-vibe-api-acp"
        bound_vibe_home.mkdir(parents=True, mode=0o700)
        (bound_vibe_home / "config.toml").write_text('active_model = "zai-glm-5-4"\n', encoding="utf-8")
        (bound_vibe_home / "trusted_folders.toml").write_text("", encoding="utf-8")
        os.chmod(bound_vibe_home / "config.toml", 0o600)
        os.chmod(bound_vibe_home / "trusted_folders.toml", 0o600)
        token = hermes_constants.set_hermes_home_override(bound_home)
        try:
            child_env = client_module._child_environment(api_model_route=True)
        finally:
            hermes_constants.reset_hermes_home_override(token)
        self.assertEqual(child_env["HERMES_HOME"], str(bound_home.resolve()))
        self.assertEqual(child_env["VIBE_HOME"], str(bound_vibe_home.resolve()))

    def test_nested_request_restores_outer_model_route(self) -> None:
        with patch.object(client_module, "_response_from_wire", side_effect=lambda result, model: model):
            result = self._call("mistral-large-4-0", nest=True)
        self.assertEqual(result, "mistral-large-4-0")
        commands = [Path(row["args"][0]).name for row in self.records]
        self.assertEqual(commands, ["vibe-acp-local", "vibe-api-acp-local", "vibe-acp-local"])
        self.assertEqual(getattr(self.client._spawn_state, "stack", []), [])

    def test_stream_close_cancels_only_its_child_and_registry_drains(self) -> None:
        entered = threading.Event()
        release = threading.Event()
        stream = LiveStream(lambda _live: (entered.set(), release.wait(5)), "zai-glm-5-4")
        state = CallState(stream, "zai-glm-5-4")
        self.client._spawn_state.stack = [state]
        proc = self.client._spawn()
        self.assertTrue(entered.wait(2))
        stream.close()
        self.assertTrue(proc.terminated)
        release.set()
        self.client._release_process(proc)
        self.assertTrue(proc.waited)
        self.assertEqual(self.client._active_processes, set())
        self.assertTrue(self.client.is_closed)

    def test_frozen_snapshot_keeps_executable_api_launcher(self) -> None:
        from providers import plugin_reload

        installed = self.hermes_home / "plugins" / "model-providers" / "mistral-vibe-acp"
        installed.parent.mkdir(parents=True)
        shutil.copytree(PLUGIN, installed, ignore=shutil.ignore_patterns("__pycache__", "tests"))
        snapshot = plugin_reload._snapshot(installed, "request-local-route-test")
        launcher = snapshot / "vibe-api-acp-local"
        self.assertTrue(launcher.is_file())
        self.assertTrue(os.access(launcher, os.X_OK))
        self.assertEqual(os.stat(launcher).st_mode & 0o777, 0o755)
        self.assertTrue(client_module._api_vibe_home(self.hermes_home).is_dir())

    def test_api_launcher_reads_one_private_key_and_execs_sibling(self) -> None:
        env_file = self.hermes_home / ".env"
        env_file.write_text("HERMES_CUSTOM_API_MISTRAL_AI_API_KEY='unit-test-value'\n", encoding="utf-8")
        os.chmod(env_file, 0o600)
        wrapper_path = PLUGIN / "vibe-api-acp-local"
        loader = importlib.machinery.SourceFileLoader("vibe_api_launcher_route_test", str(wrapper_path))
        spec = importlib.util.spec_from_loader("vibe_api_launcher_route_test", loader)
        launcher = importlib.util.module_from_spec(spec)
        assert spec and spec.loader
        spec.loader.exec_module(launcher)
        before = os.environ.get("MISTRAL_API_KEY")
        os.environ["HERMES_VIBE_API_KEY_ROUTE"] = "glm54"
        os.environ["HERMES_HOME"] = str(self.hermes_home)
        argv = [str(wrapper_path), "--child-arg"]
        with patch.object(sys, "argv", argv), patch.object(launcher.os, "execv") as execv:
            launcher.main()
        execv.assert_called_once()
        executable, args = execv.call_args.args
        self.assertEqual(Path(executable).name, "vibe-acp-local")
        self.assertEqual(args, [executable, "--child-arg"])
        self.assertEqual(os.environ["MISTRAL_API_KEY"], "unit-test-value")
        self.assertNotIn("HERMES_VIBE_API_KEY_ROUTE", os.environ)
        if before is None:
            os.environ.pop("MISTRAL_API_KEY", None)
        else:
            os.environ["MISTRAL_API_KEY"] = before


if __name__ == "__main__":
    unittest.main()
