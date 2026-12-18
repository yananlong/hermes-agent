"""No-inference contracts for the Vibe 3.2.1 structured ACP provider."""

from __future__ import annotations

import asyncio
import importlib
import importlib.util
import json
import os
import shutil
import subprocess
import sys
import textwrap
import time
import types
from pathlib import Path
from types import SimpleNamespace as NS

import pytest

_HERE = Path(__file__).resolve()
# Standalone repo: the test sits in <plugin-repo>/tests/ next to the plugin modules.
# In the Hermes tree the same file sits in <hermes>/tests/ and the plugin is under
# plugins/model-providers/mistral-vibe-acp/.
PLUGIN_DIR = _HERE.parents[1]
if not (PLUGIN_DIR / "vibe3_acp.py").is_file():
    PLUGIN_DIR = PLUGIN_DIR / "plugins/model-providers/mistral-vibe-acp"
VIBE_BINARY = os.environ.get("VIBE_ACP_BINARY") or shutil.which("vibe-acp")


@pytest.fixture(autouse=True)
def _sandbox_hermes_home(tmp_path: Path, monkeypatch):
    """These standalone tests may run outside the Hermes repo's isolation conftest."""
    for variable, name in (("HOME", "fixture-home"), ("HERMES_HOME", "fixture-hermes"),
                           ("VIBE_HOME", "fixture-vibe")):
        directory = tmp_path / name
        directory.mkdir()
        monkeypatch.setenv(variable, str(directory))


def _add_installed_vibe_to_path() -> bool:
    """Use the installed Vibe interpreter for its private protocol package, if available."""
    # Vibe includes native Rust modules. Keep them out of Hermes' broad test
    # process unless an operator explicitly runs this isolated integration suite.
    if os.environ.get("HERMES_TEST_VIBE_321") != "1":
        return False
    if importlib.util.find_spec("mistralai_vibe_local_harness") is not None:
        return True
    if not VIBE_BINARY:
        return False
    try:
        first_line = Path(VIBE_BINARY).read_text(encoding="utf-8-sig").splitlines()[0]
        shebang = first_line.removeprefix("#!").split()
        interpreter = os.environ.get("VIBE_ACP_PYTHON") or (shebang[0] if shebang else "")
        if not interpreter or not Path(interpreter).is_file():
            return False
        result = subprocess.run(
            [
                interpreter,
                "-c",
                "import site; print('\\n'.join(site.getsitepackages()))",
            ],
            text=True,
            capture_output=True,
            check=True,
            timeout=10,
        )
        for raw_path in result.stdout.splitlines():
            if raw_path and raw_path not in sys.path:
                sys.path.insert(0, raw_path)
        return importlib.util.find_spec("mistralai_vibe_local_harness") is not None
    except (OSError, subprocess.SubprocessError, ValueError):
        return False


VIBE_AVAILABLE = _add_installed_vibe_to_path()
try:
    VIBE_VERSION = importlib.metadata.version("mistral-vibe")
except importlib.metadata.PackageNotFoundError:
    VIBE_VERSION = None
VIBE_321 = VIBE_AVAILABLE and VIBE_VERSION == "3.2.1"
if VIBE_AVAILABLE:
    from mistralai_vibe_local_harness.protocol import (
        RustAssistantMessage,
        RustCompletionResult,
        RustCompletionResultToolCallPart,
        RustJsonToolArguments,
        RustModelToolCallPart,
        RustReasoningPart,
        RustReasoningTextContent,
        RustSystemMessage,
        RustTextContentBlock,
        RustTokenUsage,
        RustToolMessage,
        RustUserMessage,
    )
    from mistralai_vibe_local_harness.vibe._credentials import StaticProviderCredentials
    from mistralai_vibe_local_harness.vibe._runtime_config import (
        LocalModelRoute,
        LocalRuntimeAdapterConfig,
    )
else:
    RustCompletionResult = None


def _plugin_package():
    """Load modules as a private package without importing Hermes' provider registration."""
    package = sys.modules.get("hermes_vibe_acp")
    if package is None:
        package = types.ModuleType("hermes_vibe_acp")
        package.__path__ = [str(PLUGIN_DIR)]
        sys.modules[package.__name__] = package
    return package


def _vibe_types():
    assert VIBE_AVAILABLE
    return importlib.import_module("mistralai_vibe_local_harness.protocol")


def _schema() -> dict:
    return {
        "type": "function",
        "function": {
            "name": "delegate_task",
            "description": "Spawn isolated subagents.",
            "parameters": {
                "type": "object",
                "properties": {
                    "tasks": {
                        "type": "array",
                        "items": {
                            "type": "object",
                            "properties": {
                                "goal": {"type": "string"},
                                "context": {"type": "string"},
                                "group": {"type": "string"},
                            },
                            "required": ["goal"],
                        },
                    }
                },
                "required": ["tasks"],
            },
        },
    }


def _delegate_arguments(goal: str = "inspect the delegated task") -> str:
    return json.dumps(
        {
            "tasks": [
                {"goal": goal, "context": "Read the supplied evidence and report a concise result.", "group": "batch-a"},
                {"goal": "check an independent detail", "context": "Return the exact file and line.", "group": "batch-a"},
            ]
        },
        separators=(",", ":"),
    )


def _isolate_child_home(monkeypatch, tmp_path: Path) -> Path:
    user_home = tmp_path / "user-home"
    vibe_home = tmp_path / "vibe-home"
    user_home.mkdir()
    vibe_home.mkdir()
    runtime_dir = user_home / "runtime"
    runtime_dir.mkdir(mode=0o700)
    monkeypatch.setenv("HOME", str(user_home))
    monkeypatch.setenv("XDG_CONFIG_HOME", str(user_home / "config"))
    monkeypatch.setenv("XDG_DATA_HOME", str(user_home / "data"))
    monkeypatch.setenv("XDG_RUNTIME_DIR", str(runtime_dir))
    monkeypatch.setenv("VIBE_HOME", str(vibe_home))
    return vibe_home


def _completion_payload(*, label: str = "answer", call_id: str = "call-vibe-123") -> dict:
    return {
        "parts": [
            {"type": "reasoning", "content": [{"type": "text", "text": "brief reasoning"}]},
            {"type": "text", "text": label},
            {"type": "tool_call", "id": call_id, "name": "delegate_task", "arguments_json": _delegate_arguments()},
        ],
        "finish_reason": "tool_call",
        "usage": {"input_tokens": 37, "output_tokens": 12, "total_tokens": 49,
                  "cached_input_tokens": 4, "reasoning_tokens": 3},
    }


def _fake_acp_server(tmp_path: Path, *, block: bool = False) -> tuple[Path, Path]:
    """Create a local ACP peer that returns a structured result and never performs inference."""
    log_path = tmp_path / "acp-requests.jsonl"
    completion = json.dumps(_completion_payload())
    script = tmp_path / "fake_vibe_acp.py"
    script.write_text(
        textwrap.dedent(
            f"""
            import json
            import signal
            import sys
            import time
            from pathlib import Path

            log_path = Path(sys.argv[1])
            block_calls = {block!r}
            completion = json.loads({completion!r})
            config = [
                {{"id": "model", "category": "model", "currentValue": "mistral-large-4-0",
                  "options": [{{"value": "mistral-large-4-0"}}, {{"value": "mistral-medium-3.5"}}]}},
                {{"id": "thinking", "category": "thinking", "currentValue": "high",
                  "options": [{{"value": "off"}}, {{"value": "low"}}, {{"value": "high"}}]}},
            ]
            def record(value):
                with log_path.open("a", encoding="utf-8") as stream:
                    stream.write(json.dumps(value) + "\\n")
            def respond(request, result):
                print(json.dumps({{"jsonrpc": "2.0", "id": request["id"], "result": result}}), flush=True)
            def cancelled(_signal, _frame):
                record({{"event": "cancelled"}})
                raise SystemExit(0)
            signal.signal(signal.SIGTERM, cancelled)
            for line in sys.stdin:
                request = json.loads(line)
                method = request.get("method")
                params = request.get("params") or {{}}
                record({{"method": method, "params": params}})
                if method == "initialize":
                    respond(request, {{"protocolVersion": 1}})
                elif method == "session/new":
                    respond(request, {{"sessionId": "fake-session", "configOptions": config}})
                elif method == "session/set_config_option":
                    option = next(row for row in config if row["id"] == params["configId"])
                    option["currentValue"] = params["value"]
                    respond(request, {{"configOptions": config}})
                elif method == "_hermes/v1/complete":
                    message = params["messages"][-1]
                    label = message["content"]
                    if block_calls:
                        started = Path(sys.argv[2]) / (label + ".started")
                        release = Path(sys.argv[2]) / (label + ".release")
                        started.write_text("started", encoding="utf-8")
                        while not release.exists():
                            time.sleep(0.02)
                    if params.get("stream"):
                        update = {{"sessionUpdate": "agent_message_chunk", "content": {{"text": "answer"}}}}
                        print(json.dumps({{"jsonrpc": "2.0", "method": "session/update",
                            "params": {{"sessionId": params["sessionId"], "update": update}}}}), flush=True)
                        thought = {{"sessionUpdate": "agent_thought_chunk", "content": {{"text": "brief reasoning"}}}}
                        print(json.dumps({{"jsonrpc": "2.0", "method": "session/update",
                            "params": {{"sessionId": params["sessionId"], "update": thought}}}}), flush=True)
                    result = {{"model": params["model"], "actionId": "fake-action", "completion": completion}}
                    respond(request, result)
                else:
                    respond(request, {{}})
            """
        ),
        encoding="utf-8",
    )
    return script, log_path


def _fake_vibe3_acp_process(tmp_path: Path) -> tuple[Path, Path, Path, Path]:
    """Run the installed Vibe ACP server with its Mistral SDK seam replaced locally."""
    log_path = tmp_path / "fake-mistral-requests.jsonl"
    config_path = tmp_path / "fake-vibe-route.json"
    env_config_path = tmp_path / "vibe-environment-config.json"
    script = tmp_path / "fake_backend_vibe_acp.py"
    script.write_text(
        textwrap.dedent(
            f"""
            import json
            import runpy
            import sys
            import asyncio
            from pathlib import Path
            from types import SimpleNamespace as NS

            log_path = Path({str(log_path)!r})
            config_path = Path({str(config_path)!r})
            env_config_path = Path({str(env_config_path)!r})
            from vibe.core.config.layers.environment import EnvironmentLayer
            from vibe.core.config.vibe_schema import VibeConfigSchema
            environment = asyncio.run(EnvironmentLayer(schema=VibeConfigSchema)._build_config_snapshot()).data
            env_config_path.write_text(json.dumps({{
                name: environment.get(name) for name in (
                    "disabled_tools", "enable_mcp", "enable_connectors", "enabled_plugins",
                    "disabled_plugins", "experimental_enable_remote_plugins", "enable_telemetry",
                )
            }}), encoding="utf-8")
            class Events:
                async def __aenter__(self): return self
                async def __aexit__(self, *_args): return None
                def __aiter__(self):
                    async def rows():
                        yield {{"choices": [{{"index": 0, "delta": {{"content": [
                            {{"type": "thinking", "thinking": [{{"type": "text", "text": "fake reasoning"}}]}},
                            {{"type": "text", "text": "fake structured answer"}},
                        ]}}, "finish_reason": None}}]}}
                        yield {{"choices": [{{"index": 0, "delta": {{"tool_calls": [{{
                            "index": 0, "id": "call-process-321",
                            "function": {{"name": "delegate_task", "arguments": {str(_delegate_arguments())!r}}},
                        }}]}}, "finish_reason": "tool_calls"}}],
                            "usage": {{"prompt_tokens": 41, "completion_tokens": 17, "total_tokens": 58}}}}
                    return rows()

            class Chat:
                async def stream_async(self, **kwargs):
                    allowed = ("model", "reasoning_effort", "temperature", "max_tokens", "tool_choice")
                    row = {{key: kwargs.get(key) for key in allowed}}
                    with log_path.open("a", encoding="utf-8") as stream:
                        stream.write(json.dumps(row) + "\\n")
                    with (log_path.parent / 'fake-mistral-history.jsonl').open('a', encoding='utf-8') as stream:
                        stream.write(json.dumps(kwargs.get('messages'), default=lambda value:
                            value.model_dump(mode='json') if hasattr(value, 'model_dump') else str(value)) + '\\n')
                    return Events()

            class Client:
                def __init__(self): self.chat = Chat()

            import mistralai_vibe_local_harness.vibe.adapters.mistral as adapter
            import mistralai_vibe_local_harness.vibe._completion as completion
            adapter.Mistral = lambda *_args, **_kwargs: Client()
            original_execute = completion.execute_completion
            async def inspect_config(action, messages, tools, config, **kwargs):
                safe = {{
                    "active_model_alias": config.active_model_alias,
                    "active_route_model": config.active_model.model,
                    "active_thinking": config.active_model.thinking,
                }}
                config_path.write_text(json.dumps(safe), encoding="utf-8")
                return await original_execute(action, messages, tools, config, **kwargs)
            completion.execute_completion = inspect_config
            runpy.run_path({str(PLUGIN_DIR / 'vibe3_acp.py')!r}, run_name="__main__")
            """
        ),
        encoding="utf-8",
    )
    return script, log_path, config_path, env_config_path


def _read_log(path: Path) -> list[dict]:
    if not path.exists():
        return []
    return [json.loads(line) for line in path.read_text(encoding="utf-8-sig").splitlines() if line]


def _wait_for(path: Path, timeout: float = 10.0) -> None:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if path.exists():
            return
        time.sleep(0.02)
    raise AssertionError(f"timed out waiting for {path}")


@pytest.mark.skipif(not VIBE_AVAILABLE, reason="Vibe 3.2.1 protocol package is not installed")
def test_wire_preserves_tool_ids_results_schemas_choice_and_usage():
    _plugin_package()
    wire = importlib.import_module("hermes_vibe_acp.wire")
    messages = [
        {"role": "system", "content": "system prompt"},
        {"role": "developer", "content": "developer instruction"},
        {"role": "user", "content": [{"type": "text", "text": "delegate this"}]},
        {
            "role": "assistant",
            "content": "Starting delegation.",
            "tool_calls": [
                {
                    "id": "call-vibe-123",
                    "type": "function",
                    "function": {"name": "delegate_task", "arguments": _delegate_arguments()},
                }
            ],
        },
        {"role": "tool", "name": "delegate_task", "tool_call_id": "call-vibe-123", "content": "accepted"},
    ]
    tools = [tool for tool in wire.tools_to_vibe([_schema()])]
    converted = wire.messages_to_vibe(messages)

    assert isinstance(converted[0], RustSystemMessage)
    assert isinstance(converted[1], RustSystemMessage)
    assert isinstance(converted[2], RustUserMessage)
    assert isinstance(converted[3], RustAssistantMessage)
    call = next(part for part in converted[3].content if isinstance(part, RustModelToolCallPart))
    assert call.id == "call-vibe-123"
    assert call.name == "delegate_task"
    assert call.arguments.value["tasks"][0]["group"] == "batch-a"
    assert isinstance(call.arguments, RustJsonToolArguments)
    result = converted[4]
    assert isinstance(result, RustToolMessage)
    assert (result.tool_call_id, result.name, result.outcome) == ("call-vibe-123", "delegate_task", "success")
    assert tools[0].parameters == _schema()["function"]["parameters"]
    assert wire.tool_choice_to_mistral(
        {"type": "function", "function": {"name": "delegate_task"}}, tools
    ) == {"type": "function", "function": {"name": "delegate_task"}}

    response = wire.result_to_openai(
        NS(
            action_id="action-1",
            result=RustCompletionResult.model_validate(_completion_payload(call_id="call-vibe-123")),
        ),
        "mistral-medium-3.5",
    )
    message = response.choices[0].message
    assert message.tool_calls[0].id == "call-vibe-123"
    assert message.tool_calls[0].call_id == "call-vibe-123"
    assert json.loads(message.tool_calls[0].function.arguments)["tasks"][1]["goal"] == "check an independent detail"
    assert message.reasoning_content == "brief reasoning"
    assert response.usage.prompt_tokens == 37
    assert response.usage.completion_tokens == 12
    assert response.usage.total_tokens == 49
    assert response.usage.prompt_tokens_details.cached_tokens == 4
    assert response.usage.completion_tokens_details.reasoning_tokens == 3
    assert response.choices[0].finish_reason == "tool_calls"


_PNG_1PX = (
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="
)


def _data_url(mime: str = "image/png", payload: str = _PNG_1PX) -> str:
    return f"data:{mime};base64,{payload}"


def test_wire_maps_user_images_and_keeps_text_order():
    """A data-URL image becomes a Vibe image block in place; surrounding text keeps order."""
    _plugin_package()
    from hermes_vibe_acp.wire import normalized_messages

    messages = [{
        "role": "user",
        "content": [
            {"type": "text", "text": "before "},
            {"type": "image_url", "image_url": {"url": _data_url()}},
            {"type": "text", "text": " after"},
        ],
    }]
    assert normalized_messages(messages) == [{
        "role": "user",
        "content": [
            {"type": "text", "text": "before "},
            {"type": "image", "data": _PNG_1PX, "mime_type": "image/png"},
            {"type": "text", "text": " after"},
        ],
    }]


def test_wire_accepts_a_bare_image_url_string_and_drops_the_detail_hint():
    """Both Chat Completions image_url shapes are accepted; detail has no Vibe equivalent."""
    _plugin_package()
    from hermes_vibe_acp.wire import normalized_messages

    messages = [{
        "role": "user",
        "content": [
            {"type": "image_url", "image_url": _data_url("image/jpeg")},
            {"type": "image_url", "image_url": {"url": _data_url("image/webp"), "detail": "low"}},
        ],
    }]
    content = normalized_messages(messages)[0]["content"]
    assert content == [
        {"type": "image", "data": _PNG_1PX, "mime_type": "image/jpeg"},
        {"type": "image", "data": _PNG_1PX, "mime_type": "image/webp"},
    ]


def test_wire_maps_an_image_in_a_tool_result():
    """Vibe's tool message content is a content-block list, so a tool result may carry pixels."""
    _plugin_package()
    from hermes_vibe_acp.wire import normalized_messages

    history = [
        {"role": "assistant", "content": None, "tool_calls": [{
            "id": "call-shot", "type": "function", "function": {"name": "screenshot", "arguments": "{}"},
        }]},
        {"role": "tool", "tool_call_id": "call-shot", "content": [
            {"type": "text", "text": "screen:"},
            {"type": "image_url", "image_url": {"url": _data_url()}},
        ]},
    ]
    result = normalized_messages(history)[1]
    assert result == {
        "role": "tool", "tool_call_id": "call-shot", "name": "screenshot", "outcome": "success",
        "content": [
            {"type": "text", "text": "screen:"},
            {"type": "image", "data": _PNG_1PX, "mime_type": "image/png"},
        ],
    }


@pytest.mark.parametrize("messages, match", [
    ([{"role": "user", "content": [
        {"type": "image_url", "image_url": {"url": "https://example.com/a.png"}}]}],
     "remote URL not supported"),
    ([{"role": "user", "content": [
        {"type": "image_url", "image_url": "http://example.com/a.png"}]}],
     "remote URL not supported"),
    ([{"role": "user", "content": [
        {"type": "image_url", "image_url": {"url": "file:///tmp/a.png"}}]}],
     "must be base64 data URLs"),
    ([{"role": "user", "content": [
        {"type": "image_url", "image_url": {"url": "data:image/png"}}]}],
     "no comma"),
    ([{"role": "user", "content": [
        {"type": "image_url", "image_url": {"url": "data:image/png;base64,"}}]}],
     "payload is empty"),
    ([{"role": "user", "content": [
        {"type": "image_url", "image_url": {"url": "data:image/png;base64,not base64!"}}]}],
     "not valid base64"),
    ([{"role": "user", "content": [
        {"type": "image_url", "image_url": {"url": "data:application/pdf;base64,AAAA"}}]}],
     "image/<type>"),
    ([{"role": "user", "content": [
        {"type": "image_url", "image_url": {"url": "data:image/png,AAAA"}}]}],
     "base64-encoded"),
    ([{"role": "system", "content": [
        {"type": "image_url", "image_url": {"url": _data_url()}}]}],
     "cannot carry an image in a system message"),
    ([{"role": "user", "content": [
        {"type": "input_audio", "input_audio": {"data": "AAAA", "format": "wav"}}]}],
     "cannot represent"),
    ([{"role": "user", "content": [
        {"type": "video_url", "video_url": {"url": "data:video/mp4;base64,AAAA"}}]}],
     "cannot represent"),
    ([{"role": "assistant", "content": [
        {"type": "image_url", "image_url": {"url": _data_url()}}]}],
     "cannot carry an image"),
])
def test_wire_refuses_images_it_cannot_carry(messages, match):
    _plugin_package()
    from hermes_vibe_acp.wire import UnsupportedPayload, normalized_messages

    with pytest.raises(UnsupportedPayload, match=match):
        normalized_messages(messages)


def test_wire_passes_more_than_eight_images_through_to_the_vendor():
    """The provider does not truncate or refuse: the vendor keeps the 8 most recent images.

    Refusing here would fail every later turn of a conversation that ever held nine images,
    because the provider sends the full history on every call. The vendor's adapter already
    replaces older images with an explicit text notice, so the ceiling stays the vendor's.
    """
    _plugin_package()
    from hermes_vibe_acp.wire import normalized_messages

    content = [{"type": "text", "text": "nine frames"}] + [
        {"type": "image_url", "image_url": {"url": _data_url()}} for _ in range(9)
    ]
    parts = normalized_messages([{"role": "user", "content": content}])[0]["content"]
    assert [part["type"] for part in parts] == ["text"] + ["image"] * 9


def test_text_only_history_normalises_exactly_as_before_image_support():
    """The pre-image wire bytes: one joined text part per message, no extra parts."""
    _plugin_package()
    from hermes_vibe_acp.wire import normalized_messages

    history = [
        {"role": "system", "content": "system prompt"},
        {"role": "developer", "content": [{"type": "text", "text": "dev "}, "rule"]},
        {"role": "user", "content": [{"type": "text", "text": "one "}, {"type": "text", "text": "two"}]},
        {"role": "assistant", "content": [{"type": "text", "text": "answer"}], "tool_calls": [{
            "id": "call-1", "type": "function", "function": {"name": "terminal", "arguments": "{}"},
        }]},
        {"role": "tool", "tool_call_id": "call-1", "content": [{"type": "text", "text": "out "}, "put"]},
    ]
    assert normalized_messages(history) == [
        {"role": "system", "content": [{"type": "text", "text": "system prompt"}]},
        {"role": "system", "content": [{"type": "text", "text": "dev rule"}]},
        {"role": "user", "content": [{"type": "text", "text": "one two"}]},
        {"role": "assistant", "content": [
            {"type": "text", "text": "answer"},
            {"type": "tool_call", "id": "call-1", "name": "terminal",
             "arguments": {"type": "json", "raw": "{}", "value": {}}},
        ]},
        {"role": "tool", "tool_call_id": "call-1", "name": "terminal", "outcome": "success",
         "content": [{"type": "text", "text": "out put"}]},
    ]


@pytest.mark.skipif(not VIBE_AVAILABLE, reason="Vibe 3.2.1 protocol package is not installed")
def test_wire_rejects_unsupported_message_content_and_schema_fields():
    _plugin_package()
    wire = importlib.import_module("hermes_vibe_acp.wire")
    with pytest.raises(wire.UnsupportedPayload, match="refusal"):
        wire.messages_to_vibe([{"role": "assistant", "content": None, "refusal": "declined"}])
    with pytest.raises(wire.UnsupportedPayload, match="strict"):
        wire.tools_to_vibe(
            [{"type": "function", "function": {**_schema()["function"], "strict": True}}]
        )


def test_fake_acp_round_trip_uses_exact_session_model_and_effort(tmp_path: Path, monkeypatch):
    _plugin_package()
    from hermes_vibe_acp.client import VibeACPClient

    script, log_path = _fake_acp_server(tmp_path)
    _isolate_child_home(monkeypatch, tmp_path)
    client = VibeACPClient(acp_command=sys.executable, acp_args=[str(script), str(log_path)])
    try:
        response = client.chat.completions.create(
            model="mistral-medium-3.5",
            messages=[
                {"role": "user", "content": "delegate this"},
                {"role": "assistant", "content": None, "tool_calls": [
                    {"id": "prior-call", "type": "function", "function": {
                        "name": "delegate_task", "arguments": _delegate_arguments("continue the nested plan")
                    }}
                ]},
                {"role": "tool", "name": "delegate_task", "tool_call_id": "prior-call", "content": "child ready"},
            ],
            tools=[_schema()],
            tool_choice={"type": "function", "function": {"name": "delegate_task"}},
            reasoning_effort="low",
            temperature=0.25,
            max_tokens=123,
            timeout=20,
        )
    finally:
        client.close()

    call = response.choices[0].message.tool_calls[0]
    assert call.id == "call-vibe-123"
    assert json.loads(call.function.arguments)["tasks"][0]["goal"] == "inspect the delegated task"
    assert response.usage.total_tokens == 49
    assert response.model == "mistral-medium-3.5"
    records = _read_log(log_path)
    init = next(row["params"] for row in records if row["method"] == "initialize")
    session_new = next(row["params"] for row in records if row["method"] == "session/new")
    payload = next(row["params"] for row in records if row["method"] == "_hermes/v1/complete")
    assert init["clientCapabilities"] == {}
    assert session_new["mcpServers"] == []
    assert payload["model"] == "mistral-medium-3.5"
    assert payload["reasoningEffort"] == "low"
    assert payload["messages"][1]["tool_calls"][0]["id"] == "prior-call"
    assert payload["messages"][2]["tool_call_id"] == "prior-call"
    assert payload["tools"] == [_schema()]
    assert payload["toolChoice"] == {"type": "function", "function": {"name": "delegate_task"}}


def test_fake_acp_round_trip_carries_a_user_image_part_to_the_child(tmp_path: Path, monkeypatch):
    """The parent validates the image and sends the raw part; the child builds the Vibe block."""
    _plugin_package()
    from hermes_vibe_acp.client import VibeACPClient

    script, log_path = _fake_acp_server(tmp_path)
    _isolate_child_home(monkeypatch, tmp_path)
    client = VibeACPClient(acp_command=sys.executable, acp_args=[str(script), str(log_path)])
    image = {"type": "image_url", "image_url": {"url": _data_url("image/webp"), "detail": "high"}}
    try:
        response = client.chat.completions.create(
            model="mistral-large-4-0",
            messages=[{"role": "user", "content": [{"type": "text", "text": "look:"}, image]}],
            timeout=20,
        )
    finally:
        client.close()

    assert response.choices[0].message.tool_calls[0].id == "call-vibe-123"
    payload = next(row["params"] for row in _read_log(log_path) if row["method"] == "_hermes/v1/complete")
    assert payload["messages"][0]["content"][1] == image


@pytest.mark.parametrize("include_usage", [True, False])
def test_stream_accepts_hermes_usage_request_and_preserves_tool_calls(tmp_path: Path, monkeypatch, include_usage):
    _plugin_package()
    from hermes_vibe_acp.client import VibeACPClient

    script, log_path = _fake_acp_server(tmp_path)
    _isolate_child_home(monkeypatch, tmp_path)
    client = VibeACPClient(acp_command=sys.executable, acp_args=[str(script), str(log_path)])
    try:
        stream = client.chat.completions.create(
            model="mistral-medium-3.5",
            messages=[{"role": "user", "content": "delegate this"}],
            tools=[_schema()],
            stream=True,
            stream_options={"include_usage": include_usage},
            timeout=20,
        )
        chunks = list(stream)
    finally:
        client.close()

    calls = [call for chunk in chunks for choice in chunk.choices
             for call in getattr(choice.delta, "tool_calls", None) or []]
    assert [(call.id, call.function.name) for call in calls] == [("call-vibe-123", "delegate_task")]
    if include_usage:
        assert chunks[-1].usage.total_tokens == 49
    else:
        assert all(chunk.usage is None for chunk in chunks)


def test_live_stream_cancels_only_its_child_and_leaves_concurrent_sibling_running(tmp_path: Path, monkeypatch):
    _plugin_package()
    from hermes_vibe_acp.client import VibeACPClient

    script, log_path = _fake_acp_server(tmp_path, block=True)
    _isolate_child_home(monkeypatch, tmp_path)
    client = VibeACPClient(
        acp_command=sys.executable,
        acp_args=[str(script), str(log_path), str(tmp_path)],
    )
    first = client.chat.completions.create(
        model="mistral-large-4-0", messages=[{"role": "user", "content": "first"}],
        tools=[_schema()], stream=True, timeout=30,
    )
    second = client.chat.completions.create(
        model="mistral-large-4-0", messages=[{"role": "user", "content": "second"}],
        tools=[_schema()], stream=True, timeout=30,
    )
    try:
        _wait_for(tmp_path / "first.started")
        _wait_for(tmp_path / "second.started")
        first.close()
        release = tmp_path / "second.release"
        release.write_text("go", encoding="utf-8")
        chunks = list(second)
        assert any(getattr(chunk.choices[0].delta, "tool_calls", None) for chunk in chunks if chunk.choices)
        assert (tmp_path / "first.started").exists()
        assert any(row.get("event") == "cancelled" for row in _read_log(log_path))
        assert sum(
            row.get("params", {}).get("messages", [{}])[-1].get("content") == "first"
            and row.get("method") == "_hermes/v1/complete"
            for row in _read_log(log_path)
        ) == 1
    finally:
        first.close()
        second.close()
        client.close()


def test_chat_options_and_content_that_cannot_be_represented_fail_before_spawn(tmp_path: Path, monkeypatch):
    _plugin_package()
    from hermes_vibe_acp.client import VibeACPClient

    script, log_path = _fake_acp_server(tmp_path)
    _isolate_child_home(monkeypatch, tmp_path)
    client = VibeACPClient(acp_command=sys.executable, acp_args=[str(script), str(log_path)])
    with pytest.raises(ValueError, match="response_format"):
        client.chat.completions.create(
            messages=[{"role": "user", "content": "json please"}],
            response_format={"type": "json_object"},
        )
    with pytest.raises(ValueError, match="stream_options"):
        client.chat.completions.create(
            messages=[{"role": "user", "content": "hello"}],
            stream=True,
            stream_options={"include_usage": True, "unknown": True},
        )
    with pytest.raises(ValueError, match="remote URL not supported"):
        client.chat.completions.create(
            messages=[{"role": "user", "content": [
                {"type": "image_url", "image_url": {"url": "https://example.com/shot.png"}},
            ]}],
        )
    with pytest.raises(ValueError, match="not valid base64"):
        client.chat.completions.create(
            messages=[{"role": "user", "content": [
                {"type": "image_url", "image_url": {"url": "data:image/png;base64,not base64!"}},
            ]}],
        )
    assert not log_path.exists()


@pytest.mark.parametrize("bad_part", [
    {"type": "tool_call", "id": "call-1", "name": "terminal", "arguments_json": "{broken"},
    {"type": "tool_call", "id": "call-1", "name": "terminal", "arguments_json": "[]"},
    {"type": "tool_call", "id": "", "name": "terminal", "arguments_json": "{}"},
    {"type": "image", "data": "not-supported"},
    {"type": "reasoning", "content": [{"type": "redacted", "data": "not-replayable"}]},
])
def test_invalid_completion_is_rejected_without_native_protocol(bad_part):
    _plugin_package()
    from hermes_vibe_acp.client import _response_from_wire

    payload = _completion_payload()
    payload["parts"] = [bad_part]
    with pytest.raises(RuntimeError, match="invalid structured completion"):
        _response_from_wire({"completion": payload}, "mistral-large-4-0")


def test_wire_preserves_exact_escaped_tool_arguments_without_native_protocol():
    _plugin_package()
    from hermes_vibe_acp.client import _response_from_wire
    from hermes_vibe_acp.wire import normalized_messages

    arguments = json.dumps({"command": "printf '%s\\n' 'a\\b \"quoted\" café'"}, ensure_ascii=False)
    payload = _completion_payload()
    payload["parts"] = [{"type": "tool_call", "id": "call-escape", "name": "terminal", "arguments_json": arguments}]
    call = _response_from_wire({"actionId": "one", "completion": payload}, "mistral-large-4-0").choices[0].message.tool_calls[0]
    assert call.function.arguments == arguments
    history = normalized_messages([
        {"role": "assistant", "content": None, "tool_calls": [{
            "id": call.id, "type": "function", "function": {"name": "terminal", "arguments": arguments},
        }]},
        {"role": "tool", "tool_call_id": call.id, "content": "done"},
    ])
    assert history[0]["content"][0]["arguments"]["raw"] == arguments
    assert history[1]["tool_call_id"] == "call-escape"
    assert history[1]["name"] == "terminal"


def test_wire_rejects_duplicate_tool_call_ids_instead_of_overwriting_the_first_name():
    """A repeated id cannot identify two calls: the second name would rename the first result."""
    _plugin_package()
    from hermes_vibe_acp.wire import UnsupportedPayload, normalized_messages

    history = [
        {"role": "assistant", "content": None, "tool_calls": [
            {"id": "call-dup", "type": "function", "function": {"name": "delegate_task", "arguments": "{}"}},
            {"id": "call-dup", "type": "function", "function": {"name": "terminal", "arguments": "{}"}},
        ]},
        {"role": "tool", "tool_call_id": "call-dup", "content": "done"},
    ]
    with pytest.raises(UnsupportedPayload, match="more than once"):
        normalized_messages(history)


def test_wire_rejects_a_second_result_for_one_call():
    """One call has one outcome: a duplicated result id hands the model two, one mislabelled.

    This is what a wire id collision looks like by the time it reaches the provider — two
    results carrying the live call's id. Vibe matches results to calls by id alone, so
    neither the model nor the adapter can tell which output belongs to the call.
    """
    _plugin_package()
    from hermes_vibe_acp.wire import UnsupportedPayload, normalized_messages

    history = [
        {"role": "assistant", "content": None, "tool_calls": [
            {"id": "Ke3wpZxZr", "type": "function", "function": {"name": "terminal", "arguments": "{}"}},
        ]},
        {"role": "tool", "tool_call_id": "Ke3wpZxZr", "content": "pruned delegate payload"},
        {"role": "tool", "tool_call_id": "Ke3wpZxZr", "content": "terminal output"},
    ]
    with pytest.raises(UnsupportedPayload, match="more than once"):
        normalized_messages(history)


def test_wire_rejects_a_result_whose_call_is_missing_even_when_it_names_its_tool():
    """``name`` cannot stand in for the call: a result no call asked for is unrepresentable."""
    _plugin_package()
    from hermes_vibe_acp.wire import UnsupportedPayload, normalized_messages

    history = [
        {"role": "assistant", "content": None, "tool_calls": [
            {"id": "Ke3wpZxZr", "type": "function", "function": {"name": "terminal", "arguments": "{}"}},
        ]},
        {"role": "tool", "name": "delegate_task", "tool_call_id": "q3EMKEkSB", "content": "pruned"},
        {"role": "tool", "tool_call_id": "Ke3wpZxZr", "content": "terminal output"},
    ]
    with pytest.raises(UnsupportedPayload, match="no matching assistant tool call"):
        normalized_messages(history)


def test_wire_keeps_one_result_per_distinct_call():
    """The refusals are narrow: distinct calls keep their own results, named or not."""
    _plugin_package()
    from hermes_vibe_acp.wire import normalized_messages

    history = [
        {"role": "assistant", "content": None, "tool_calls": [
            {"id": "call-one", "type": "function", "function": {"name": "terminal", "arguments": "{}"}},
            {"id": "call-two", "type": "function", "function": {"name": "read_file", "arguments": "{}"}},
        ]},
        {"role": "tool", "tool_call_id": "call-one", "content": "out"},
        {"role": "tool", "name": "read_file", "tool_call_id": "call-two", "content": "data"},
    ]
    results = [(row["tool_call_id"], row["name"]) for row in normalized_messages(history) if row["role"] == "tool"]
    assert results == [("call-one", "terminal"), ("call-two", "read_file")]


@pytest.mark.skipif(not VIBE_AVAILABLE, reason="Vibe 3.2.1 protocol package is not installed")
def test_messages_to_vibe_builds_native_image_blocks_in_user_and_tool_messages():
    """The native objects Vibe validates: image blocks survive in user and tool content."""
    _plugin_package()
    wire = importlib.import_module("hermes_vibe_acp.wire")
    types = _vibe_types()

    image_url = _data_url("image/jpeg")
    converted = wire.messages_to_vibe([
        {"role": "user", "content": [
            {"type": "text", "text": "before"},
            {"type": "image_url", "image_url": {"url": image_url, "detail": "low"}},
            {"type": "text", "text": "after"},
        ]},
        {"role": "assistant", "content": None, "tool_calls": [{
            "id": "call-shot", "type": "function", "function": {"name": "screenshot", "arguments": "{}"},
        }]},
        {"role": "tool", "tool_call_id": "call-shot", "content": [
            {"type": "text", "text": "screen:"},
            {"type": "image_url", "image_url": image_url},
        ]},
    ])

    user, tool = converted[0], converted[2]
    assert isinstance(user, types.RustUserMessage)
    assert [part.type for part in user.content] == ["text", "image", "text"]
    assert isinstance(user.content[1], types.RustImageContentBlock)
    assert (user.content[1].data, user.content[1].mime_type) == (_PNG_1PX, "image/jpeg")
    assert user.content[1].model_dump(mode="json", by_alias=True)["mimeType"] == "image/jpeg"
    assert isinstance(tool, types.RustToolMessage)
    assert [part.type for part in tool.content] == ["text", "image"]
    assert isinstance(tool.content[1], types.RustImageContentBlock)


@pytest.mark.skipif(not VIBE_AVAILABLE, reason="Vibe 3.2.1 protocol package is not installed")
def test_vendor_adapter_keeps_the_eight_most_recent_images_and_replaces_older_ones():
    """The ceiling is the vendor's: it keeps 8 and turns older images into its text notice.

    This is why the provider passes every image through instead of refusing a request with
    more than eight: the vendor's own, already implemented policy is the one the model sees.
    """
    from mistralai_vibe_local_harness.vibe.adapters import mistral as vendor_adapter

    payloads = [
        {"role": "user", "content": [
            {"type": "text", "text": f"frame {index}"},
            {"type": "image_url", "image_url": {"url": _data_url()}},
        ]}
        for index in range(9)
    ]
    kept = vendor_adapter._keep_recent_images(payloads)
    image_rows = [part for row in kept for part in row["content"] if part["type"] == "image_url"]
    assert len(image_rows) == 8
    assert kept[0]["content"][1] == {"type": "text", "text": vendor_adapter._DROPPED_IMAGE_TEXT}
    assert all(row["content"][1]["type"] == "image_url" for row in kept[1:])


def test_real_vibe_child_does_not_require_native_package_in_hermes_parent(tmp_path: Path, monkeypatch):
    if not VIBE_BINARY:
        pytest.skip("vibe-acp executable is not on PATH")
    first = Path(VIBE_BINARY).read_text(encoding="utf-8-sig").splitlines()[0].removeprefix("#!").split()
    vibe_python = os.environ.get("VIBE_ACP_PYTHON") or (first[0] if first else "")
    if not vibe_python or not Path(vibe_python).is_file():
        pytest.skip("installed Vibe Python interpreter is unavailable")
    vibe_home = _isolate_child_home(monkeypatch, tmp_path)
    (vibe_home / ".env").write_text("MISTRAL_API_KEY=unit-test-no-inference\n", encoding="utf-8")
    script, backend_log, _route_log, _env_config_log = _fake_vibe3_acp_process(tmp_path)
    parent_script = tmp_path / "hermes_parent.py"
    parent_script.write_text(textwrap.dedent(f"""
        import importlib.util
        import sys
        import types

        sys.path.insert(0, {str(Path.cwd())!r})
        assert importlib.util.find_spec('mistralai_vibe_local_harness') is None
        package = types.ModuleType('hermes_vibe_acp')
        package.__path__ = [{str(PLUGIN_DIR)!r}]
        sys.modules[package.__name__] = package
        from hermes_vibe_acp.client import VibeACPClient
        client = VibeACPClient(acp_command={vibe_python!r}, acp_args=[{str(script)!r}])
        try:
            response = client.chat.completions.create(
                model='mistral-medium-3.5',
                messages=[{{'role': 'user', 'content': 'delegate the request'}}],
                tools=[{_schema()!r}],
                tool_choice={{'type': 'function', 'function': {{'name': 'delegate_task'}}}},
                timeout=60,
            )
            call = response.choices[0].message.tool_calls[0]
            followup = client.chat.completions.create(
                model='mistral-medium-3.5',
                messages=[
                    {{'role': 'user', 'content': 'delegate the request'}},
                    {{'role': 'assistant', 'content': None, 'tool_calls': [{{
                        'id': call.id, 'type': 'function', 'function': {{
                            'name': call.function.name, 'arguments': call.function.arguments,
                        }},
                    }}]}},
                    {{'role': 'tool', 'tool_call_id': call.id, 'name': call.function.name,
                      'content': 'child-result-expected'}},
                ],
                tools=[{_schema()!r}],
                timeout=60,
            )
        finally:
            client.close()
        assert response.choices[0].message.tool_calls[0].id == 'call-process-321'
        assert followup.choices[0].message.tool_calls[0].id == 'call-process-321'
        assert response.usage.total_tokens == 58
        assert 'mistralai_vibe_local_harness' not in sys.modules
        assert importlib.util.find_spec('mistralai_vibe_local_harness') is None
    """), encoding="utf-8")
    result = subprocess.run([sys.executable, "-I", str(parent_script)], capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=90, check=False)
    assert result.returncode == 0, result.stdout + result.stderr
    assert _read_log(backend_log)[0]["tool_choice"] == {"type": "function", "function": {"name": "delegate_task"}}
    history = _read_log(tmp_path / "fake-mistral-history.jsonl")
    assert len(history) == 2
    assert "call-process-321" in json.dumps(history[1])
    assert "child-result-expected" in json.dumps(history[1])
    assert "delegate_task" in json.dumps(history[1])


def test_child_environment_keeps_vibe_launcher_settings_and_drops_hermes_keys(monkeypatch):
    _plugin_package()
    from hermes_vibe_acp.client import _child_environment

    monkeypatch.setenv("VIBE_ACP_BINARY", "/opt/vibe/bin/vibe-acp")
    monkeypatch.setenv("VIBE_ACP_PYTHON", "/opt/vibe/bin/python")
    monkeypatch.setenv("VIBE_CLI_OIDC_ORGANIZATION_ID", "vibe-org")
    monkeypatch.setenv("OPENAI_API_KEY", "hermes-openai-secret")
    monkeypatch.setenv("HERMES_API_KEY", "hermes-generic-secret")
    monkeypatch.setenv("MISTRAL_API_KEY", "shell-key-is-not-inherited")
    env = _child_environment()
    assert env["VIBE_ACP_BINARY"] == "/opt/vibe/bin/vibe-acp"
    assert env["VIBE_ACP_PYTHON"] == "/opt/vibe/bin/python"
    assert env["VIBE_CLI_OIDC_ORGANIZATION_ID"] == "vibe-org"
    assert "OPENAI_API_KEY" not in env
    assert "HERMES_API_KEY" not in env
    assert "MISTRAL_API_KEY" not in env
    assert env["VIBE_ENABLE_MCP"] == "false"
    assert env["VIBE_ENABLE_CONNECTORS"] == "false"
    assert env["VIBE_ENABLE_TELEMETRY"] == "false"


def test_provider_refuses_an_acp_bridge_without_capability_hook(monkeypatch):
    _plugin_package()
    from agent.acp_client import ACPClient
    from hermes_vibe_acp.client import VibeACPClient

    monkeypatch.delattr(ACPClient, "initialize_params")
    with pytest.raises(RuntimeError, match="initialize_params capability hook"):
        VibeACPClient(acp_command="unused")


def test_vibe_client_advertises_no_acp_tools_and_rejects_filesystem_requests(tmp_path: Path, monkeypatch):
    _plugin_package()
    from hermes_vibe_acp.client import VibeACPClient

    _isolate_child_home(monkeypatch, tmp_path)

    class Stdin:
        def __init__(self):
            self.rows = []

        def write(self, value):
            self.rows.append(value)

        def flush(self):
            return None

    process = NS(stdin=Stdin())
    client = VibeACPClient(acp_command="unused")
    try:
        assert client.initialize_params()["clientCapabilities"] == {}
        handled = client._handle_server_message(
            {
                "jsonrpc": "2.0",
                "id": 41,
                "method": "fs/read_text_file",
                "params": {"path": "/etc/passwd"},
            },
            process=process,
            cwd=str(tmp_path),
            text_parts=[],
            reasoning_parts=[],
            allow_file_requests=True,
        )
    finally:
        client.close()

    assert handled is True
    response = json.loads(process.stdin.rows[0])
    assert response["id"] == 41
    assert response["error"]["code"] == -32601
    assert "does not expose ACP client tools" in response["error"]["message"]


def test_provider_profile_honors_external_process_command_override(tmp_path: Path, monkeypatch):
    _plugin_package()
    profile_module = importlib.import_module("hermes_vibe_acp.profile")
    profile = profile_module.VibeACPProfile(name="mistral-vibe-profile-test")
    _isolate_child_home(monkeypatch, tmp_path)
    client = profile.create_client(
        api_key="mistral-vibe-profile-test",
        base_url="process://mistral-vibe-structured",
        command="/tmp/replacement-vibe-acp",
        args=["--test-extension"],
    )
    try:
        assert client._acp_command == "/tmp/replacement-vibe-acp"
        assert client._acp_args == ["--test-extension"]
    finally:
        client.close()


@pytest.mark.skipif(not VIBE_321, reason="Vibe 3.2.1 is not installed")
def test_real_vibe_acp_process_fake_backend_structured_round_trip(tmp_path: Path, monkeypatch):
    _plugin_package()
    from hermes_vibe_acp.client import VibeACPClient

    if not VIBE_BINARY:
        pytest.skip("vibe-acp executable is not on PATH")
    first = Path(VIBE_BINARY).read_text(encoding="utf-8-sig").splitlines()[0].removeprefix("#!").split()
    python = os.environ.get("VIBE_ACP_PYTHON") or (first[0] if first else "")
    if not python or not Path(python).is_file():
        pytest.skip("installed Vibe Python interpreter is unavailable")

    vibe_home = _isolate_child_home(monkeypatch, tmp_path)
    (vibe_home / ".env").write_text("MISTRAL_API_KEY=unit-test-no-inference\n", encoding="utf-8")
    script, backend_log, route_log, env_config_log = _fake_vibe3_acp_process(tmp_path)
    client = VibeACPClient(acp_command=python, acp_args=[str(script)])
    try:
        response = client.chat.completions.create(
            model="mistral-medium-3.5",
            messages=[{"role": "user", "content": "delegate the request"}],
            tools=[_schema()],
            tool_choice={"type": "function", "function": {"name": "delegate_task"}},
            reasoning_effort="high",
            temperature=0.25,
            max_tokens=123,
            timeout=60,
        )
    finally:
        client.close()

    message = response.choices[0].message
    assert message.content == "fake structured answer"
    assert message.reasoning_content == "fake reasoning"
    assert message.tool_calls[0].id == "call-process-321"
    assert message.tool_calls[0].function.name == "delegate_task"
    assert json.loads(message.tool_calls[0].function.arguments)["tasks"][0]["group"] == "batch-a"
    assert response.model == "mistral-medium-3.5"
    assert response.usage.total_tokens == 58
    route = json.loads(route_log.read_text(encoding="utf-8-sig"))
    assert route["active_model_alias"] == "mistral-medium-3.5"
    assert route["active_route_model"] == "mistral-vibe-cli-latest"
    assert route["active_thinking"] == "high"
    env_config = json.loads(env_config_log.read_text(encoding="utf-8-sig"))
    assert env_config == {
        "disabled_tools": ["*"],
        "enable_mcp": False,
        "enable_connectors": False,
        "enabled_plugins": [],
        "disabled_plugins": ["*"],
        "experimental_enable_remote_plugins": False,
        "enable_telemetry": False,
    }
    backend_request = _read_log(backend_log)[0]
    assert backend_request == {
        "model": route["active_route_model"],
        "reasoning_effort": "high",
        "temperature": 0.25,
        "max_tokens": 123,
        "tool_choice": {"type": "function", "function": {"name": "delegate_task"}},
    }


@pytest.mark.skipif(not VIBE_321, reason="Vibe 3.2.1 is not installed")
def test_real_vibe_acp_startup_and_model_effort_writes_stay_session_only(tmp_path: Path, monkeypatch):
    _plugin_package()
    from hermes_vibe_acp.client import VibeACPClient

    if not VIBE_BINARY:
        pytest.skip("vibe-acp executable is not on PATH")
    first = Path(VIBE_BINARY).read_text(encoding="utf-8-sig").splitlines()[0].removeprefix("#!").split()
    python = os.environ.get("VIBE_ACP_PYTHON") or (first[0] if first else "")
    if not python or not Path(python).is_file():
        pytest.skip("installed Vibe Python interpreter is unavailable")
    vibe_home = _isolate_child_home(monkeypatch, tmp_path)
    (vibe_home / ".env").write_text("MISTRAL_API_KEY=unit-test-no-inference\n", encoding="utf-8")
    config_path = vibe_home / "config.yaml"
    before_config = config_path.read_bytes() if config_path.exists() else None
    monkeypatch.setenv("VIBE_ACP_BINARY", VIBE_BINARY)
    monkeypatch.setenv("VIBE_ACP_PYTHON", python)
    client = VibeACPClient(acp_command=str(PLUGIN_DIR / "vibe-acp-local"))
    try:
        with client._session(60, allow_file_requests=False) as (session, request):
            model_option = next(row for row in session["configOptions"] if row["id"] == "model")
            default_model = model_option["currentValue"]
            alternate = next(row["value"] for row in model_option["options"] if row["value"] != default_model)
            assert client._select_model(request, session, alternate) == alternate
            thinking = next(row for row in session["configOptions"] if row.get("id") == "thinking")
            effort = next(row["value"] for row in thinking["options"] if row["value"] != thinking["currentValue"])
            client._select_reasoning(request, session, effort)
            assert next(row for row in session["configOptions"] if row["id"] == "model")["currentValue"] == alternate
            assert next(row for row in session["configOptions"] if row["id"] == "thinking")["currentValue"] == effort
            sibling = request("session/new", {"cwd": client._acp_cwd, "mcpServers": []})
            assert next(row for row in sibling["configOptions"] if row["id"] == "model")["currentValue"] == default_model
    finally:
        client.close()
    after_config = config_path.read_bytes() if config_path.exists() else None
    assert after_config == before_config


@pytest.mark.skipif(not VIBE_321, reason="Vibe 3.2.1 private APIs are not installed")
def test_unified_completion_is_structured_and_hermes_delegation_executor_owns_calls(monkeypatch):
    _plugin_package()
    from hermes_vibe_acp import vibe3_extension
    from agent import tool_executor
    from tools.delegate_task_tool import DELEGATE_TASK_SCHEMA
    from vibe.acp.agent import VibeAcpAgent
    from vibe.app_server import _model, _runtime_resources
    from vibe.app_server._runtime_resources import ConfigResource
    from vibe.app_server._unified_harness_backend_adapter import UnifiedHarnessBackendAdapter
    import mistralai_vibe_local_harness.vibe.adapters.mistral as mistral_adapter

    # Preserve class methods because install() intentionally patches Vibe's private API in-process.
    for target, name in (
        (ConfigResource, "write_model"),
        (VibeAcpAgent, "ext_method"),
        (VibeAcpAgent, "prompt"),
        (VibeAcpAgent, "_create_session"),
        (mistral_adapter, "Mistral"),
        (_model, "validate_wire"),
    ):
        monkeypatch.setattr(target, name, getattr(target, name))
    monkeypatch.setattr(_model, "validate_wire", lambda _schema, value: value)
    sent_requests: list[dict] = []

    class FakeEvents:
        async def __aenter__(self):
            return self

        async def __aexit__(self, *_args):
            return None

        def __aiter__(self):
            async def events():
                yield {
                    "choices": [{"index": 0, "delta": {"content": [
                        {"type": "thinking", "thinking": [{"type": "text", "text": "brief reasoning"}]},
                        {"type": "text", "text": "answer"},
                    ]}, "finish_reason": None}]
                }
                yield {
                    "choices": [{"index": 0, "delta": {"tool_calls": [{
                        "index": 0,
                        "id": "call-nested-123",
                        "function": {"name": "delegate_task", "arguments": _delegate_arguments()},
                    }]}, "finish_reason": "tool_calls"}],
                    "usage": {"prompt_tokens": 37, "completion_tokens": 12, "total_tokens": 49,
                              "prompt_tokens_details": {"cached_tokens": 4}},
                }
            return events()

    class FakeChat:
        async def stream_async(self, **kwargs):
            sent_requests.append(kwargs)
            return FakeEvents()

    class FakeMistralClient:
        chat = FakeChat()

    monkeypatch.setattr(mistral_adapter, "Mistral", lambda *_args, **_kwargs: FakeMistralClient())
    vibe3_extension.install()

    # Directly exercise the patched Vibe config seam: the remote config write is session-only.
    writes = []

    class FakeConnection:
        async def connect(self):
            return self

        async def request(self, method, params):
            writes.append((method, params))
            return NS(applied=True, runtime="runtime", status="applied", rejected=False, reason=None, failures=[])

    resource = object.__new__(ConfigResource)
    resource._connection = FakeConnection()
    resource._state = NS(session_id="session-one")
    applied_runtime = []
    resource._apply_runtime = applied_runtime.append
    status = asyncio.run(resource.write_model(model_alias="mistral-medium-3.5", reasoning_effort="high"))
    assert status == "applied"
    assert writes[0][0] == "config/model/write"
    assert writes[0][1].session_only is True
    assert applied_runtime == ["runtime"]

    model = "mistral-medium-3.5"
    route = LocalModelRoute(model=model, thinking="high")
    config = LocalRuntimeAdapterConfig(
        provider="mistral", backend="mistral", api_style="openai", model=model,
        active_model=route, active_model_alias=model, thinking="high",
        credentials=StaticProviderCredentials("fake-provider-token"),
    )
    root = object.__new__(UnifiedHarnessBackendAdapter)
    object.__setattr__(root, "_adapter_config", config)
    object.__setattr__(root, "_session", NS(session_id="session-one"))
    active_model = NS(alias=model, thinking="high")
    session = NS(
        id="session-one",
        app_server=NS(resources=NS(config=NS(current=NS(active_model=active_model)))),
    )
    updates = []

    class FakeACPClient:
        async def session_update(self, **kwargs):
            updates.append(kwargs)

    class FakeAgent:
        client = FakeACPClient()
        _harness_host = NS(_servers=[NS(_root=root)])

        def _get_session(self, session_id):
            assert session_id == "session-one"
            return session

    response = asyncio.run(
        VibeAcpAgent.ext_method(
            FakeAgent(),
            "hermes/v1/complete",
            {
                "sessionId": "session-one",
                "model": model,
                "reasoningEffort": "high",
                "messages": [{"role": "user", "content": "delegate the request"}],
                "tools": [{
                    "type": "function",
                    "function": {
                        "name": "delegate_task",
                        "description": "Spawn subagents.",
                        "parameters": DELEGATE_TASK_SCHEMA["parameters"],
                    },
                }],
                "toolChoice": {"type": "function", "function": {"name": "delegate_task"}},
                "stream": True,
                "temperature": 0.25,
                "maxTokens": 123,
            },
        )
    )
    assert response["model"] == model
    completion = RustCompletionResult.model_validate(response["completion"])
    converted = importlib.import_module("hermes_vibe_acp.wire").result_to_openai(
        NS(action_id=response["actionId"], result=completion), model
    )
    tool_call = converted.choices[0].message.tool_calls[0]
    assert tool_call.id == "call-nested-123"
    assert converted.choices[0].message.reasoning_content == "brief reasoning"
    assert converted.usage.total_tokens == 49
    sdk_request = sent_requests[0]
    assert sdk_request["model"] == model
    assert sdk_request["reasoning_effort"] == "high"
    assert sdk_request["temperature"] == 0.25
    assert sdk_request["max_tokens"] == 123
    assert sdk_request["tool_choice"] == {"type": "function", "function": {"name": "delegate_task"}}
    assert any(update["update"].session_update == "agent_message_chunk" for update in updates)
    assert any(update["update"].session_update == "agent_thought_chunk" for update in updates)

    # Feed Vibe's structured result into Hermes' real normal tool executor. Its
    # delegate_task registry route keeps the IDs and nested task schema intact.
    import tools.delegate_task_tool  # registers the built-in Hermes dispatcher
    dispatched = []

    def run_executor_call(call, depth):
        agent = NS(
            _interrupt_requested=False,
            _incremental_persistence_failed=False,
            _delegate_spinner=None,
            _delegate_depth=depth,
            _should_emit_quiet_tool_messages=lambda: False,
            _dispatch_delegate_task=lambda args: dispatched.append((depth, args)) or "delegation accepted",
        )
        rows = []

        def execute_middleware(_agent, *, function_args, execute, **_kwargs):
            result = execute(function_args)
            return tool_executor._ManagedToolResult(
                result=result,
                args=function_args,
                middleware_trace=[],
                blocked=False,
                dispatched=True,
            )

        def publish(_agent, messages, ref, managed, **_kwargs):
            messages.append({
                "role": "tool", "name": ref.name, "tool_call_id": ref.call_id,
                "content": managed.result,
            })
            return True

        with monkeypatch.context() as patch:
            patch.setattr(tool_executor, "_budget_for_agent", lambda _agent: object())
            patch.setattr(tool_executor, "_start_quiet_tool_spinner", lambda *_args, **_kwargs: None)
            patch.setattr(tool_executor, "_run_sequential_tool_execution_middleware", execute_middleware)
            patch.setattr(tool_executor, "_publish_sequential_result", publish)
            tool_executor._execute_tool_calls_sequential(
                agent, NS(tool_calls=[call]), rows, "task", finalize=False,
            )
        return rows

    root_rows = run_executor_call(tool_call, depth=0)
    nested = NS(
        id="call-child-456",
        type="function",
        function=NS(name="delegate_task", arguments=_delegate_arguments("child delegates again")),
    )
    child_rows = run_executor_call(nested, depth=1)
    assert [depth for depth, _args in dispatched] == [0, 1]
    assert dispatched[0][1]["tasks"][0]["group"] == "batch-a"
    assert dispatched[1][1]["tasks"][0]["goal"] == "child delegates again"
    assert root_rows[0]["tool_call_id"] == "call-nested-123"
    assert child_rows[0]["tool_call_id"] == "call-child-456"

    with pytest.raises(Exception, match="Vibe agent loop is disabled"):
        asyncio.run(VibeAcpAgent.prompt(FakeAgent(), "session-one", []))
    with pytest.raises(Exception, match="do not accept ACP MCP servers"):
        asyncio.run(
            VibeAcpAgent._create_session(
                FakeAgent(), Path("/tmp"), None, mcp_servers=[object()],
            )
        )


def test_private_api_version_gate_fails_closed(monkeypatch):
    _plugin_package()
    extension = importlib.import_module("hermes_vibe_acp.vibe3_extension")
    monkeypatch.setattr(extension, "version", lambda _name: "3.2.2")
    with pytest.raises(RuntimeError, match="supports Vibe 3.2.1"):
        extension.install()


# ── Route properties the structured provider owns ────────────────────────────────
#
# Vibe 3.2.1's extension refuses any session whose Unified Harness route is not the
# ``mistral`` backend (vibe3_extension.install/extension), so EVERY alias this provider
# offers -- including ``deepseek-…`` and ``zai-…`` names -- is executed through Mistral's
# API. Mistral accepts only a nine-character alphanumeric ``tool_call_id`` ("Unexpected
# tool call id"), and the chat-completions transport only rewrites ids for mistral.ai hosts
# and Mistral-named models. The profile therefore declares the backend itself.

_ECHO_ACP_SERVER = r'''
"""Scripted ACP peer: unique session per ``session/new``; echoes session + prompt."""
import json
import sys
import uuid
from pathlib import Path

log_path = Path(sys.argv[1])
config = [
    {"id": "model", "category": "model", "currentValue": "mistral-large-4-0",
     "options": [{"value": "mistral-large-4-0"}, {"value": "deepseek-v4-1-flash-1017"}]},
    {"id": "thinking", "category": "thinking", "currentValue": "high",
     "options": [{"value": "off"}, {"value": "high"}]},
]


def record(value):
    with log_path.open("a", encoding="utf-8") as stream:
        stream.write(json.dumps(value) + "\n")


def respond(request, result):
    print(json.dumps({"jsonrpc": "2.0", "id": request["id"], "result": result}), flush=True)


for line in sys.stdin:
    request = json.loads(line)
    method = request.get("method")
    params = request.get("params") or {}
    record({"method": method, "params": params})
    if method == "initialize":
        respond(request, {"protocolVersion": 1})
    elif method == "session/new":
        respond(request, {"sessionId": "session-" + uuid.uuid4().hex[:8], "configOptions": config})
    elif method == "session/set_config_option":
        option = next(row for row in config if row["id"] == params["configId"])
        option["currentValue"] = params["value"]
        respond(request, {"configOptions": config})
    elif method == "_hermes/v1/complete":
        label = params["messages"][-1]["content"]
        text = "%s:%s" % (params["sessionId"], label)
        if params.get("stream"):
            update = {"sessionUpdate": "agent_message_chunk", "content": {"text": text}}
            print(json.dumps({"jsonrpc": "2.0", "method": "session/update",
                              "params": {"sessionId": params["sessionId"], "update": update}}), flush=True)
        completion = {
            "parts": [{"type": "text", "text": text}],
            "finish_reason": "stop",
            "usage": {"input_tokens": len(label), "output_tokens": 1,
                      "total_tokens": len(label) + 1},
        }
        respond(request, {"model": params["model"], "actionId": "action-echo", "completion": completion})
    else:
        respond(request, {})
'''


def _echo_acp_server(tmp_path: Path) -> tuple[Path, Path]:
    log_path = tmp_path / "echo-acp-requests.jsonl"
    script = tmp_path / "echo_vibe_acp.py"
    script.write_text(_ECHO_ACP_SERVER, encoding="utf-8")
    return script, log_path


def test_registered_profile_declares_the_mistral_backend_of_every_alias_it_serves():
    """The route property lives on the registered profile, not on a model name."""
    package = _plugin_package()
    source = PLUGIN_DIR / "__init__.py"
    exec(compile(source.read_text(encoding="utf-8"), str(source), "exec"), package.__dict__)  # the plugin's own registration

    import providers

    profile = providers.get_provider_profile("vibe-acp")  # the alias the fleet routes on
    assert profile is not None, "the provider did not register"
    assert profile.name == "mistral-vibe-acp"
    assert profile.requires_mistral_tool_ids is True
    # The registered profile describes exactly what the wire carries: images in user
    # messages and in tool-result messages.
    assert profile.supports_vision is True
    assert profile.supports_vision_tool_messages is True
    # Core routes a user image natively from these per-model entries, not from the flags.
    # Only models measured to read pixels are declared; zai-glm-5-3 rejects images.
    assert profile.model_capabilities == {
        "deepseek-v4-1-flash-1017": {"supports_vision": True},
        "mistral-large-4-0": {"supports_vision": True},
        "zai-glm-5-4": {"supports_vision": True},
        "mistral-5-0-flash": {"supports_vision": True},
        "mistral-5-0-nano": {"supports_vision": True},
    }
    assert "zai-glm-5-3" not in profile.model_capabilities


def test_wire_tool_ids_are_mistral_shaped_for_aliases_that_are_not_mistral_named():
    """A Hermes tool turn must survive on the ``deepseek-…``/``zai-…`` aliases too.

    Everything here is Hermes's own send path: the transport strips history sidecars and
    rewrites ids, then the provider validates the result exactly as Vibe will.
    """
    _plugin_package()
    from hermes_vibe_acp import wire
    from hermes_vibe_acp.profile import VibeACPProfile
    from agent.message_metadata import PERSISTENCE_ONLY_MESSAGE_FIELDS
    from agent.transports.chat_completions import ChatCompletionsTransport

    profile = VibeACPProfile(name="mistral-vibe-acp")
    # Ids Hermes synthesises or inherits from another provider are not Mistral-shaped.
    assistant_call_id = "call-01HZX9ABC"
    history = [
        {"role": "user", "content": "delegate this", "timestamp": 1.0},
        {
            "role": "assistant",
            "content": "Working on it.",
            "reasoning": "think",
            "finish_reason": "tool_calls",
            "timestamp": 2.0,
            "reasoning_content": "think",
            "tool_calls": [{
                "id": assistant_call_id,
                "call_id": assistant_call_id,
                "response_item_id": "fc_01HZX9ABC",
                "type": "function",
                "function": {"name": "delegate_task", "arguments": _delegate_arguments()},
            }],
        },
        {
            "role": "tool",
            "name": "delegate_task",
            "tool_name": "delegate_task",
            "content": "accepted",
            "tool_call_id": assistant_call_id,
            "timestamp": 3.0,
            "effect_disposition": "none",
            "_tool_output_risk": {"risk": "low"},
        },
    ]
    api_messages = []
    for row in history:  # agent.turn_context.assemble_api_request's outgoing copy
        row = dict(row)
        for key in PERSISTENCE_ONLY_MESSAGE_FIELDS:
            row.pop(key, None)
        row.pop("finish_reason", None)
        api_messages.append(row)

    for model in ("mistral-large-4-0", "deepseek-v4-1-flash-1017", "zai-glm-5-3-flash-vibe-free"):
        kwargs = ChatCompletionsTransport().build_kwargs(
            model, [dict(row) for row in api_messages], [_schema()],
            provider_profile=profile, provider_name="mistral-vibe-acp",
            base_url="process://mistral-vibe-structured",
        )
        converted = wire.normalized_messages(kwargs["messages"])
        call = next(part for part in converted[1]["content"] if part["type"] == "tool_call")
        result = converted[2]
        assert call["name"] == "delegate_task"
        assert len(call["id"]) == 9 and call["id"].isalnum(), (model, call["id"])
        assert result["tool_call_id"] == call["id"], model
        assert result["outcome"] == "success"
        assert call["arguments"]["value"]["tasks"][0]["group"] == "batch-a"


def test_concurrent_completions_keep_their_own_acp_session(tmp_path: Path, monkeypatch):
    """One shared client, two children in flight: no session, text or usage cross-talk."""
    _plugin_package()
    import threading

    from hermes_vibe_acp.client import VibeACPClient

    script, log_path = _echo_acp_server(tmp_path)
    _isolate_child_home(monkeypatch, tmp_path)
    client = VibeACPClient(acp_command=sys.executable, acp_args=[str(script), str(log_path)])
    replies: dict[str, tuple[str, int]] = {}
    failures: list[BaseException] = []

    def run(label: str) -> None:
        try:
            response = client.chat.completions.create(
                model="mistral-large-4-0",
                messages=[{"role": "user", "content": label}],
                tools=[_schema()],
                timeout=30,
            )
            replies[label] = (response.choices[0].message.content, response.usage.prompt_tokens)
        except BaseException as exc:  # surfaced by the assertion below
            failures.append(exc)

    threads = [threading.Thread(target=run, args=(label,)) for label in ("alpha", "beta")]
    try:
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join(timeout=60)
    finally:
        client.close()

    assert not failures, failures
    assert sorted(replies) == ["alpha", "beta"]
    sessions = {}
    for label, (answer, prompt_tokens) in replies.items():
        session_id, echoed = answer.split(":", 1)
        assert echoed == label, (label, answer)
        # The usage belongs to this completion's own prompt, not to the sibling in flight.
        assert prompt_tokens == len(label), (label, prompt_tokens)
        sessions[label] = session_id
    assert len(set(sessions.values())) == 2, sessions
    records = _read_log(log_path)
    created = [row for row in records if row["method"] == "session/new"]
    completions = [row["params"] for row in records if row["method"] == "_hermes/v1/complete"]
    assert len(created) == 2
    assert {row["sessionId"] for row in completions} == set(sessions.values())
    for payload in completions:
        label = payload["messages"][-1]["content"]
        assert replies[label][0].startswith(payload["sessionId"] + ":")


def test_streamed_chunks_carry_text_only_and_never_the_tool_call_json(tmp_path: Path, monkeypatch):
    """The user sees assistant text; a tool call arrives as a structured delta, never as JSON."""
    _plugin_package()
    from hermes_vibe_acp.client import VibeACPClient

    script, log_path = _fake_acp_server(tmp_path)
    _isolate_child_home(monkeypatch, tmp_path)
    client = VibeACPClient(acp_command=sys.executable, acp_args=[str(script), str(log_path)])
    try:
        chunks = list(client.chat.completions.create(
            model="mistral-large-4-0",
            messages=[{"role": "user", "content": "delegate this"}],
            tools=[_schema()],
            stream=True,
            timeout=30,
        ))
    finally:
        client.close()

    arguments = _delegate_arguments()
    visible = []
    tool_calls = []
    for chunk in chunks:
        for choice in chunk.choices:
            delta = choice.delta
            content = getattr(delta, "content", None)
            if content:
                visible.append(content)
            tool_calls.extend(getattr(delta, "tool_calls", None) or [])
    streamed = "".join(visible)
    assert streamed == "answer"
    for needle in ("tasks", "inspect the delegated task", "call-vibe-123", arguments):
        assert needle not in streamed
    assert [(call.id, call.function.name) for call in tool_calls] == [("call-vibe-123", "delegate_task")]
    assert json.loads(tool_calls[0].function.arguments) == json.loads(arguments)


def test_usage_buckets_arrive_in_the_buckets_hermes_prices_and_compacts_with():
    """Every number Vibe reports must land in the bucket Hermes charges and measures.

    ``prompt_tokens`` drives compaction, and the cache buckets are what make a cache read or a
    write visible instead of being folded into fresh input at the wrong rate.
    """
    _plugin_package()
    from hermes_vibe_acp import wire
    from agent.usage_pricing import normalize_usage

    payload = _completion_payload()
    payload["usage"] = {
        "input_tokens": 37, "output_tokens": 12, "total_tokens": 49,
        "cached_input_tokens": 4, "cache_write_tokens": 9, "reasoning_tokens": 3,
    }
    response = wire.result_to_openai({"action_id": "action-usage", "result": payload}, "mistral-large-4-0")
    raw = response.usage
    assert (raw.prompt_tokens, raw.completion_tokens, raw.total_tokens) == (37, 12, 49)
    assert raw.prompt_tokens_details.cached_tokens == 4
    assert raw.completion_tokens_details.reasoning_tokens == 3

    canonical = normalize_usage(raw, provider="mistral-vibe-acp", api_mode="chat_completions")
    assert (canonical.prompt_tokens, canonical.output_tokens, canonical.total_tokens) == (37, 12, 49)
    assert canonical.cache_read_tokens == 4
    assert canonical.cache_write_tokens == 9
    assert canonical.input_tokens == 37 - 4 - 9  # cache reads/writes are not fresh input
    assert canonical.reasoning_tokens == 3


# ── Stream withdrawal: Vibe retries an attempt and restates it ───────────────────
#
# Vibe's provisional emitter marks the first fragment of every attempt ``restart=True`` and
# emits a bare restart before a retry. The provider forwards the withdrawal as the versioned
# ``_hermes/v1/stream_reset`` extension notification; the consumer discards the attempt's text
# and reasoning and continues from the restated output.

def _stream_reset_parser():
    from importlib import import_module

    stream_reset = import_module("agent.stream_reset")
    parser = getattr(stream_reset, "stream_reset_from_delta", None)
    assert callable(parser), "the core checkout under test lacks the stream reset contract"
    return parser


def _consume_with_resets(chunks):
    """Minimal reset-aware consumer: the same contract the core chat loop implements."""
    parse = _stream_reset_parser()
    text: list[str] = []
    reasoning: list[str] = []
    resets: list[dict] = []
    tool_calls: list = []
    for chunk in chunks:
        if not getattr(chunk, "choices", None):
            continue
        delta = chunk.choices[0].delta
        reset = parse(delta)
        if reset is not None:
            resets.append(reset)
            if "text" in reset["scopes"]:
                text.clear()
            if "reasoning" in reset["scopes"]:
                reasoning.clear()
            continue
        if getattr(delta, "content", None):
            text.append(delta.content)
        if getattr(delta, "reasoning_content", None):
            reasoning.append(delta.reasoning_content)
        tool_calls.extend(getattr(delta, "tool_calls", None) or [])
    return "".join(text), "".join(reasoning), resets, tool_calls


def _attempt_then_retry(stream, *, resets: int = 1, final_text: str = "The answer is 42"):
    stream.text("The answer is ")
    stream.reasoning("reasoning-1 ")
    stream.text("4")
    for _ in range(resets):
        stream.reset(("text", "reasoning"), message_id="message-1")
    stream.text("The answer is ")
    stream.reasoning("reasoning-2 ")
    stream.text("42")
    return NS(
        model="mistral-large-4-0",
        usage=None,
        choices=[NS(index=0, message=NS(
            content=final_text, reasoning_content="reasoning-2 ", reasoning=None, tool_calls=None,
        ), finish_reason="stop")],
    )


def test_live_stream_reset_withdraws_text_and_reasoning():
    _plugin_package()
    from hermes_vibe_acp.live_stream import LiveStream

    text, reasoning, resets, _ = _consume_with_resets(
        list(LiveStream(lambda stream: _attempt_then_retry(stream), "mistral-large-4-0")))
    assert text == "The answer is 42"
    assert reasoning == "reasoning-2 "
    assert resets == [{"messageId": "message-1", "scopes": ("text", "reasoning")}]


def test_live_stream_two_resets_in_a_row_stay_empty_until_the_restated_attempt():
    _plugin_package()
    from hermes_vibe_acp.live_stream import LiveStream

    text, reasoning, resets, _ = _consume_with_resets(
        list(LiveStream(lambda stream: _attempt_then_retry(stream, resets=2), "mistral-large-4-0")))
    assert text == "The answer is 42"
    assert reasoning == "reasoning-2 "
    assert len(resets) == 2


def test_live_stream_refuses_a_reset_after_the_tool_call_chunk_was_emitted():
    _plugin_package()
    import pytest

    from hermes_vibe_acp.live_stream import LiveStream

    call = NS(index=0, id="call-1", type="function",
              function=NS(name="delegate_task", arguments="{}"))

    def run(stream):
        stream.text("about to call")
        return NS(model="mistral-large-4-0", usage=None, choices=[NS(index=0, message=NS(
            content="about to call", reasoning_content=None, reasoning=None, tool_calls=[call],
        ), finish_reason="tool_calls")])

    stream = LiveStream(run, "mistral-large-4-0")
    chunks = list(stream)
    assert any(getattr(chunk.choices[0].delta, "tool_calls", None)
               for chunk in chunks if chunk.choices)
    with pytest.raises(RuntimeError, match="tool call"):
        stream.reset(("text", "reasoning"), message_id="message-1")


def test_delta_publisher_emits_a_reset_only_when_a_restart_retracts_published_output():
    _plugin_package()
    import asyncio

    from hermes_vibe_acp.vibe3_extension import STREAM_RESET_UPDATE, _DeltaPublisher

    sent: list[dict] = []

    async def send(update):
        sent.append(update)

    publisher = _DeltaPublisher(send, "message-1")
    attempt_1 = [
        NS(restart=True, text="The answer is ", reasoning=""),
        NS(restart=False, text="4", reasoning=""),
        # The bare withdrawal Vibe emits before retrying, then the retry's first fragment
        # (also marked restart=True because it restates from the beginning).
        NS(restart=True, text="", reasoning=""),
        NS(restart=True, text="The answer is 42", reasoning=""),
    ]
    for delta in attempt_1:
        asyncio.run(publisher(delta))

    kinds = [(update["sessionUpdate"], update.get("text")) for update in sent]
    assert kinds == [
        ("agent_message_chunk", "The answer is "),
        ("agent_message_chunk", "4"),
        (STREAM_RESET_UPDATE, None),
        ("agent_message_chunk", "The answer is 42"),
    ]
    assert sent[2]["messageId"] == "message-1"
    assert sent[2]["scopes"] == ["text", "reasoning"]
    # A fresh attempt's first fragment is NOT a withdrawal: an ordinary stream keeps its shape.
    sent.clear()
    publisher = _DeltaPublisher(send, "message-2")
    asyncio.run(publisher(NS(restart=True, text="only attempt", reasoning="")))
    assert [update["sessionUpdate"] for update in sent] == ["agent_message_chunk"]


def test_fake_acp_restart_notification_withdraws_before_the_restated_attempt(tmp_path: Path, monkeypatch):
    """End to end over the real client: ACP reset notification → sink → LiveStream → consumer."""
    _plugin_package()
    from hermes_vibe_acp.client import VibeACPClient

    log_path = tmp_path / "restart-acp-requests.jsonl"
    completion = json.dumps({
        "parts": [
            {"type": "reasoning", "content": [{"type": "text", "text": "reasoning-2 "}]},
            {"type": "text", "text": "The answer is 42"},
        ],
        "finish_reason": "stop",
        "usage": {"input_tokens": 10, "output_tokens": 5, "total_tokens": 15},
    })
    script = tmp_path / "fake_restart_acp.py"
    script.write_text(
        textwrap.dedent(
            f"""
            import json
            import sys
            from pathlib import Path

            log_path = Path(sys.argv[1])
            completion = json.loads({completion!r})
            config = [
                {{"id": "model", "category": "model", "currentValue": "mistral-large-4-0",
                  "options": [{{"value": "mistral-large-4-0"}}]}},
                {{"id": "thinking", "category": "thinking", "currentValue": "high",
                  "options": [{{"value": "off"}}, {{"value": "high"}}]}},
            ]
            def record(value):
                with log_path.open("a", encoding="utf-8") as stream:
                    stream.write(json.dumps(value) + "\\n")
            def respond(request, result):
                print(json.dumps({{"jsonrpc": "2.0", "id": request["id"], "result": result}}), flush=True)
            def update(session_id, payload):
                print(json.dumps({{"jsonrpc": "2.0", "method": "session/update",
                    "params": {{"sessionId": session_id, "update": payload}}}}), flush=True)
            for line in sys.stdin:
                request = json.loads(line)
                method = request.get("method")
                params = request.get("params") or {{}}
                record({{"method": method, "params": params}})
                if method == "initialize":
                    respond(request, {{"protocolVersion": 1}})
                elif method == "session/new":
                    respond(request, {{"sessionId": "fake-session", "configOptions": config}})
                elif method == "session/set_config_option":
                    option = next(row for row in config if row["id"] == params["configId"])
                    option["currentValue"] = params["value"]
                    respond(request, {{"configOptions": config}})
                elif method == "_hermes/v1/complete":
                    if params.get("stream"):
                        update(params["sessionId"], {{"sessionUpdate": "agent_message_chunk",
                            "messageId": "fake-action", "content": {{"text": "The answer is "}}}})
                        update(params["sessionId"], {{"sessionUpdate": "agent_message_chunk",
                            "messageId": "fake-action", "content": {{"text": "4"}}}})
                        print(json.dumps({{"jsonrpc": "2.0", "method": "_hermes/v1/stream_reset",
                            "params": {{"sessionId": params["sessionId"], "messageId": "fake-action",
                                        "scopes": ["text", "reasoning"]}}}}), flush=True)
                        update(params["sessionId"], {{"sessionUpdate": "agent_thought_chunk",
                            "messageId": "fake-action", "content": {{"text": "reasoning-2 "}}}})
                        update(params["sessionId"], {{"sessionUpdate": "agent_message_chunk",
                            "messageId": "fake-action", "content": {{"text": "The answer is 42"}}}})
                    respond(request, {{"model": params["model"], "actionId": "fake-action",
                                      "completion": completion}})
                else:
                    respond(request, {{}})
            """
        ),
        encoding="utf-8",
    )
    _isolate_child_home(monkeypatch, tmp_path)
    client = VibeACPClient(acp_command=sys.executable, acp_args=[str(script), str(log_path)])
    try:
        chunks = list(client.chat.completions.create(
            model="mistral-large-4-0",
            messages=[{"role": "user", "content": "answer the question"}],
            stream=True,
            timeout=30,
        ))
    finally:
        client.close()

    text, reasoning, resets, _ = _consume_with_resets(chunks)
    assert text == "The answer is 42"
    assert reasoning == "reasoning-2 "
    # One provider withdrawal, fanned out per sink kind: text then reasoning.
    assert resets == [
        {"messageId": "fake-action", "scopes": ("text",)},
        {"messageId": "fake-action", "scopes": ("reasoning",)},
    ]
    assert chunks[-1].usage.total_tokens == 15
