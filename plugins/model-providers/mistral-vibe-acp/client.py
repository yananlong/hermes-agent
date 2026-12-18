"""ACP transport for the structured Vibe 3.2.1 extension."""

from __future__ import annotations

import json
import os
import subprocess
import threading
from collections import deque
from pathlib import Path
from typing import Any

from agent.acp_client import ACPClient, _jsonrpc_error

from .live_stream import LiveStream
from .wire import normalized_messages, normalized_tools, result_to_openai, tool_choice_to_mistral

_METHOD = "_hermes/v1/complete"
_DEFAULT_TIMEOUT_SECONDS = 900.0
_GLM_5_4_MODEL = "zai-glm-5-4"
_GLM_5_4_VIBE_HOME = "mistral-vibe-api-acp"


class _CallState:
    def __init__(self, stream: LiveStream | None, requested_model: str) -> None:
        self.stream = stream
        self.requested_model = requested_model
        self.process: subprocess.Popen[str] | None = None
        self.cancelled = threading.Event()
        self.lock = threading.Lock()

    def attach(self, process: subprocess.Popen[str]) -> None:
        with self.lock:
            self.process = process
            cancel_now = self.cancelled.is_set()
        if self.stream is not None:
            self.stream.attach(self.cancel)
        if cancel_now:
            self.cancel()

    def cancel(self) -> None:
        self.cancelled.set()
        with self.lock:
            process = self.process
        if process is not None:
            ACPClient._terminate_process(process)


def _hermes_home() -> Path:
    # A multiplexed gateway binds a profile home in Hermes' request context while the
    # process environment still names its launch profile. Resolve credentials and Vibe
    # configuration from the bound request home without mutating that shared environment.
    from hermes_constants import get_hermes_home

    return Path(get_hermes_home()).expanduser().resolve()


def _vibe_home() -> Path:
    return Path(os.environ.get("VIBE_HOME") or (Path.home() / ".vibe")).expanduser().resolve()


def _api_vibe_home(hermes_home: Path | None = None) -> Path:
    home = (hermes_home or _hermes_home()) / "plugin-data" / _GLM_5_4_VIBE_HOME
    if home.is_symlink() or not home.is_dir():
        raise RuntimeError("GLM 5.4's private Vibe home is missing or is a symbolic link.")
    if os.stat(home).st_mode & 0o077:
        raise RuntimeError("GLM 5.4's private Vibe home must not be accessible to group or other users.")
    for name in ("config.toml", "trusted_folders.toml"):
        path = home / name
        if path.is_symlink() or not path.is_file() or os.stat(path).st_mode & 0o077:
            raise RuntimeError(f"GLM 5.4's private Vibe home is missing a private {name}.")
    return home.resolve()


def _child_environment(*, api_model_route: bool = False) -> dict[str, str]:
    """Pass only runtime plumbing and Vibe-owned auth selectors; never Hermes API keys."""
    allowed = {
        "PATH", "HOME", "USER", "LOGNAME", "SHELL", "LANG", "LANGUAGE", "LC_ALL", "LC_CTYPE",
        "LC_MESSAGES", "LC_NUMERIC", "LC_TIME", "TMPDIR", "TMP", "TEMP", "XDG_RUNTIME_DIR",
        "XDG_CONFIG_HOME", "XDG_DATA_HOME", "DBUS_SESSION_BUS_ADDRESS", "DISPLAY", "WAYLAND_DISPLAY",
        "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY",
        "http_proxy", "https_proxy", "all_proxy", "no_proxy", "SSL_CERT_FILE", "SSL_CERT_DIR",
        "REQUESTS_CA_BUNDLE", "CURL_CA_BUNDLE", "VIBE_HOME",
        "VIBE_ACP_BINARY", "VIBE_ACP_PYTHON",
        "VIBE_BASE_URL", "VIBE_CUSTOM_CONSOLE_URL",
        "VIBE_CLI_OIDC_ENABLED", "VIBE_CLI_OIDC_ISSUER", "VIBE_CLI_OIDC_CLIENT_ID",
        "VIBE_CLI_OIDC_REDIRECT_URI", "VIBE_CLI_OIDC_AUDIENCE", "VIBE_CLI_OIDC_SCOPE",
        "VIBE_CLI_OIDC_ORGANIZATION_ID", "VIBE_CLI_OIDC_WORKSPACE_ID", "VIBE_CLI_OIDC_FLOW",
    }
    env = {key: value for key, value in os.environ.items() if key in allowed}
    env.setdefault("HOME", str(Path.home()))
    if api_model_route:
        home = _hermes_home()
        env["HERMES_HOME"] = str(home)
        env["VIBE_HOME"] = str(_api_vibe_home(home))
        env["HERMES_VIBE_API_KEY_ROUTE"] = "glm54"
    else:
        env["VIBE_HOME"] = str(_vibe_home())
    # Structured requests never enter Vibe's agent/tool/MCP/connector loop.
    env.update({
        "VIBE_DEFAULT_AGENT": "ask",
        "VIBE_DISABLED_TOOLS": '["*"]',
        "VIBE_ENABLE_MCP": "false",
        "VIBE_ENABLE_CONNECTORS": "false",
        "VIBE_ENABLED_PLUGINS": "[]",
        "VIBE_DISABLED_PLUGINS": '["*"]',
        "VIBE_EXPERIMENTAL_ENABLE_REMOTE_PLUGINS": "false",
        "VIBE_ENABLE_TELEMETRY": "false",
    })
    return env


def _private_cwd() -> Path:
    home = _vibe_home()
    if not home.exists():
        home.mkdir(parents=True, exist_ok=True, mode=0o700)
    parent = home / "scratch"
    if parent.is_symlink():
        raise RuntimeError("Vibe's private Hermes scratch parent cannot be a symbolic link.")
    parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    scratch = parent / "hermes-vibe-acp"
    if scratch.is_symlink():
        raise RuntimeError("Vibe's private Hermes scratch workspace cannot be a symbolic link.")
    scratch.mkdir(exist_ok=True, mode=0o700)
    try:
        os.chmod(scratch, 0o700)
    except OSError:
        pass
    return scratch.resolve()


class VibeACPClient(ACPClient):
    """Calls Vibe's private structured completion extension, never `session/prompt`."""

    HERMES_SKIP_TRANSPORT_WRAP = True
    HERMES_SKIP_ASYNC_WRAP = True
    default_command = str(Path(__file__).with_name("vibe-acp-local"))
    command_env_vars = ("VIBE_ACP_LOCAL_COMMAND",)
    marker_base_url = "process://mistral-vibe-structured"
    placeholder_model = "mistral-vibe"
    label = "Mistral Vibe structured ACP"
    auth_required_hint = "Sign in with Vibe (`vibe --setup`) and retry."

    def __init__(self, **kwargs: Any) -> None:
        if not callable(getattr(ACPClient, "initialize_params", None)):
            raise RuntimeError(
                "Hermes ACP transport lacks the initialize_params capability hook required by "
                "Mistral Vibe structured ACP. Update Hermes before enabling this provider."
            )
        if not callable(getattr(ACPClient, "_withdraw_stream", None)):
            raise RuntimeError(
                "Hermes ACP transport lacks the stream reset capability required by "
                "Mistral Vibe structured ACP. Update Hermes before enabling this provider."
            )
        # No repository path, project config, or project instruction file is given to Vibe.
        self._acp_cwd = str(_private_cwd())
        kwargs["acp_cwd"] = self._acp_cwd
        super().__init__(**kwargs)
        self._spawn_state = threading.local()

    def initialize_params(self) -> dict[str, Any]:
        return {
            "protocolVersion": 1,
            "clientCapabilities": {},
            "clientInfo": {"name": "hermes-agent", "title": "Hermes Agent", "version": "1"},
        }

    def _spawn(self) -> subprocess.Popen[str]:
        command = self._acp_command
        if not command:
            raise RuntimeError("Vibe ACP structured launcher is not configured.")
        stack = getattr(self._spawn_state, "stack", ())
        state = stack[-1] if stack else None
        api_model_route = state is not None and state.requested_model == _GLM_5_4_MODEL
        if api_model_route:
            command = str(Path(__file__).with_name("vibe-api-acp-local"))
        env = _child_environment(api_model_route=api_model_route)
        try:
            from hermes_cli._subprocess_compat import windows_hide_flags

            proc = subprocess.Popen(
                [command, *self._acp_args],
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
                encoding="utf-8",
                errors="replace",
                bufsize=1,
                cwd=self._acp_cwd,
                env=env,
                creationflags=windows_hide_flags(),
            )
        except FileNotFoundError as exc:
            raise RuntimeError(
                f"Could not start {self.label} launcher '{command}'. Install Vibe 3.2.1 and keep the plugin launcher executable."
            ) from exc
        except PermissionError as exc:
            raise RuntimeError(f"{self.label} launcher '{command}' is not executable.") from exc
        if proc.stdin is None or proc.stdout is None:
            proc.kill()
            raise RuntimeError(f"{self.label} process did not expose stdio pipes.")
        with self._active_process_lock:
            self._active_processes.add(proc)
            self.is_closed = False
        if state is not None:
            state.attach(proc)
        return proc

    def _handle_server_message(
        self,
        msg: dict[str, Any],
        *,
        process: subprocess.Popen[str],
        cwd: str,
        text_parts: list[str] | None,
        reasoning_parts: list[str] | None,
        allow_file_requests: bool = False,
    ) -> bool:
        method = msg.get("method")
        if method == "session/update":
            return super()._handle_server_message(
                msg,
                process=process,
                cwd=cwd,
                text_parts=text_parts,
                reasoning_parts=reasoning_parts,
                allow_file_requests=False,
            )
        if isinstance(method, str) and "id" in msg:
            if process.stdin is not None:
                error = _jsonrpc_error(msg.get("id"), -32601, "Hermes does not expose ACP client tools.")
                process.stdin.write(json.dumps(error) + "\n")
                process.stdin.flush()
            return True
        # Notifications the base client understands (e.g. the versioned stream reset) must reach it;
        # only server->client REQUESTS are refused above.
        return super()._handle_server_message(
            msg,
            process=process,
            cwd=cwd,
            text_parts=text_parts,
            reasoning_parts=reasoning_parts,
            allow_file_requests=False,
        )

    def _create_chat_completion(
        self,
        *,
        model: str | None = None,
        messages: list[dict[str, Any]] | None = None,
        timeout: Any = None,
        tools: list[dict[str, Any]] | None = None,
        tool_choice: Any = None,
        stream: bool = False,
        stream_options: dict[str, Any] | None = None,
        reasoning_effort: str | None = None,
        temperature: float | None = None,
        max_tokens: int | None = None,
        **kwargs: Any,
    ) -> Any:
        unsupported = sorted(key for key, value in kwargs.items() if value is not None)
        if unsupported:
            raise ValueError(
                "Mistral Vibe structured ACP does not support these Chat Completions options: "
                + ", ".join(unsupported)
            )
        if stream_options is not None and (
            not stream
            or not isinstance(stream_options, dict)
            or set(stream_options) - {"include_usage"}
            or ("include_usage" in stream_options and not isinstance(stream_options["include_usage"], bool))
        ):
            raise ValueError("Mistral Vibe structured ACP supports only stream_options.include_usage")
        include_usage = stream_options.get("include_usage", False) if stream_options is not None else True
        requested_model = str(model or "").strip()
        if requested_model == self.placeholder_model:
            requested_model = ""
        timeout_seconds = _effective_timeout(timeout)
        if stream:
            return LiveStream(
                lambda live: self._complete(
                    requested_model=requested_model,
                    messages=messages or [],
                    tools=tools,
                    tool_choice=tool_choice,
                    reasoning_effort=reasoning_effort,
                    temperature=temperature,
                    max_tokens=max_tokens,
                    timeout_seconds=timeout_seconds,
                    stream=live,
                ),
                requested_model or self.placeholder_model,
                include_usage=include_usage,
            )
        return self._complete(
            requested_model=requested_model,
            messages=messages or [],
            tools=tools,
            tool_choice=tool_choice,
            reasoning_effort=reasoning_effort,
            temperature=temperature,
            max_tokens=max_tokens,
            timeout_seconds=timeout_seconds,
            stream=None,
        )

    def _complete(
        self,
        *,
        requested_model: str,
        messages: list[Any],
        tools: list[Any] | None,
        tool_choice: Any,
        reasoning_effort: str | None,
        temperature: float | None,
        max_tokens: int | None,
        timeout_seconds: float,
        stream: LiveStream | None,
    ) -> Any:
        # Validate before starting Vibe so unsupported requests fail without exposing data.
        normalized_messages(messages)
        validated_tools = normalized_tools(tools)
        tool_choice_to_mistral(tool_choice, validated_tools)
        state = _CallState(stream, requested_model)
        stack = getattr(self._spawn_state, "stack", None)
        if stack is None:
            stack = []
            self._spawn_state.stack = stack
        stack.append(state)
        try:
            with self._session(timeout_seconds, allow_file_requests=False) as (session, request):
                active_model = self._select_model(request, session, requested_model)
                selected_effort = self._select_reasoning(request, session, reasoning_effort)
                payload: dict[str, Any] = {
                    "sessionId": session["sessionId"],
                    "model": active_model,
                    "reasoningEffort": selected_effort,
                    "messages": messages,
                    "tools": tools or [],
                    "toolChoice": tool_choice,
                    "stream": stream is not None,
                }
                if temperature is not None:
                    payload["temperature"] = temperature
                if max_tokens is not None:
                    payload["maxTokens"] = max_tokens
                text_sink = _StreamSink(stream, "text") if stream is not None else None
                reasoning_sink = _StreamSink(stream, "reasoning") if stream is not None else None
                result = request(
                    _METHOD,
                    payload,
                    text_parts=text_sink,
                    reasoning_parts=reasoning_sink,
                )
                if not isinstance(result, dict):
                    raise RuntimeError("Vibe returned a malformed structured completion")
                if result.get("model") != active_model:
                    raise RuntimeError(
                        f"Vibe answered with {result.get('model')!r}, requested {active_model!r}"
                    )
                return _response_from_wire(result, active_model)
        finally:
            if stack and stack[-1] is state:
                stack.pop()
            else:  # keep a nested/re-entrant request from disturbing its caller's route
                try:
                    stack.remove(state)
                except ValueError:
                    pass
            if stream is not None:
                stream.detach()

    def _select_model(self, request, session: dict[str, Any], requested: str) -> str:
        session_id = str(session.get("sessionId") or "").strip()
        if not session_id:
            raise RuntimeError("Vibe did not return a sessionId")
        if requested:
            from agent.acp_client import _model_config_option, _model_selection_request

            selection = _model_selection_request(session, requested, placeholder=self.placeholder_model)
            if selection is None:
                raise RuntimeError(f"Vibe does not offer the exact requested model {requested!r}")
            method, params = selection
            result = request(method, params)
            if isinstance(result, dict):
                session["configOptions"] = result.get("configOptions") or result.get("config_options") or session.get("configOptions")
            option = _model_config_option(session)
            if option is None or requested not in _option_values(option) or option.get("currentValue") != requested:
                raise RuntimeError(f"Vibe did not activate the exact requested model {requested!r}")
            return requested
        from agent.acp_client import _model_config_option

        option = _model_config_option(session)
        current = option.get("currentValue") if option else None
        if not isinstance(current, str) or not current:
            raise RuntimeError("Vibe did not report its active model")
        return current

    def _select_reasoning(self, request, session: dict[str, Any], effort: str | None) -> str | None:
        if effort is None or not str(effort).strip():
            return None
        requested = str(effort).strip().lower()
        selected = "off" if requested == "none" else requested
        option = next(
            (
                row
                for row in (session.get("configOptions") or [])
                if isinstance(row, dict) and (row.get("id") == "thinking" or row.get("category") == "thinking")
            ),
            None,
        )
        if option is None or selected not in _option_values(option):
            raise RuntimeError(f"Vibe does not offer the exact requested reasoning effort {requested!r}")
        session_id = str(session["sessionId"])
        result = request(
            "session/set_config_option",
            {"sessionId": session_id, "configId": str(option.get("id") or "thinking"), "value": selected},
        )
        if isinstance(result, dict):
            session["configOptions"] = result.get("configOptions") or result.get("config_options") or session.get("configOptions")
        updated = next(
            (
                row
                for row in (session.get("configOptions") or [])
                if isinstance(row, dict) and (row.get("id") == "thinking" or row.get("category") == "thinking")
            ),
            None,
        )
        if updated is None or updated.get("currentValue") != selected:
            raise RuntimeError(f"Vibe did not activate reasoning effort {selected!r}")
        return selected


class _StreamSink(list):
    def __init__(self, stream: LiveStream, kind: str) -> None:
        super().__init__()
        self.stream = stream
        self.kind = kind

    def append(self, value: str) -> None:
        super().append(value)
        if self.kind == "text":
            self.stream.text(value)
        else:
            self.stream.reasoning(value)

    def reset(self, scopes: tuple[str, ...], *, message_id: str = "") -> None:
        """Withdraw this sink's fragments for the kinds the provider retracted."""
        self.clear()
        kinds = tuple(scope for scope in scopes if scope == self.kind)
        if kinds:
            self.stream.reset(kinds, message_id=message_id)


def _option_values(option: dict[str, Any]) -> list[str]:
    return [
        str(row.get("value"))
        for row in option.get("options") or []
        if isinstance(row, dict) and isinstance(row.get("value"), str)
    ]


def _response_from_wire(result: dict[str, Any], model: str) -> Any:
    """Convert the custom ACP result into the facade shape Hermes already consumes."""
    error = result.get("error")
    if isinstance(error, dict):
        raise RuntimeError(f"Vibe structured completion failed: {error.get('message') or error}")
    try:
        return result_to_openai({
            "action_id": str(result.get("actionId") or "vibe-wire"),
            "result": result.get("completion"),
        }, model)
    except Exception as exc:
        raise RuntimeError(f"Vibe returned an invalid structured completion: {exc}") from exc


def _effective_timeout(timeout: Any) -> float:
    if isinstance(timeout, (int, float)):
        return max(0.1, float(timeout))
    candidates = [getattr(timeout, name, None) for name in ("read", "connect", "write", "pool", "timeout")]
    return max((float(item) for item in candidates if isinstance(item, (int, float)) and item > 0), default=_DEFAULT_TIMEOUT_SECONDS)
