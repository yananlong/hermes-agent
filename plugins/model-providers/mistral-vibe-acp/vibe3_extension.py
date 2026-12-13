"""Version-locked Vibe 3.2.1 adapter for Hermes-owned structured completion."""

from __future__ import annotations

import asyncio
from contextvars import ContextVar
from dataclasses import replace
from importlib.metadata import version
from typing import Any
from uuid import uuid4

SUPPORTED_VERSION = "3.2.1"
METHOD = "hermes/v1/complete"
# ext_notification prefixes the wire method with "_", so the peer sees ``_hermes/v1/stream_reset``.
STREAM_RESET_METHOD = "hermes/v1/stream_reset"
STREAM_RESET_UPDATE = "_hermes/v1/stream_reset"
_NO_TOOL_CHOICE = object()
_TOOL_CHOICE: ContextVar[Any] = ContextVar("hermes_vibe_tool_choice", default=_NO_TOOL_CHOICE)


class _DeltaPublisher:
    """Forward Vibe provisional fragments as ACP updates, withdrawing a retried attempt first.

    Vibe marks the first fragment of EVERY attempt ``restart=True`` (a recovered or re-dispatched
    completion restates content from the beginning). Only a restart that follows published output
    is a withdrawal; emitting one for an ordinary stream's first fragment would be a no-op event
    the consumer has to ignore, so it is suppressed here.
    """

    def __init__(self, send: Any, message_id: str) -> None:
        self._send = send
        self._message_id = message_id
        self._published = False

    async def __call__(self, delta: Any) -> None:
        if delta.restart and self._published:
            await self._send({
                "sessionUpdate": STREAM_RESET_UPDATE,
                "messageId": self._message_id,
                "scopes": ["text", "reasoning"],
            })
            self._published = False
        if delta.text:
            await self._send({
                "sessionUpdate": "agent_message_chunk",
                "messageId": self._message_id,
                "text": delta.text,
            })
            self._published = True
        if delta.reasoning:
            await self._send({
                "sessionUpdate": "agent_thought_chunk",
                "messageId": self._message_id,
                "text": delta.reasoning,
            })
            self._published = True


def install() -> None:
    installed = version("mistral-vibe")
    if installed != SUPPORTED_VERSION:
        raise RuntimeError(
            f"The Hermes structured Vibe extension supports Vibe {SUPPORTED_VERSION}; found {installed}."
        )

    from acp.schema import AgentMessageChunk, AgentThoughtChunk, TextContentBlock
    from vibe.acp.agent import VibeAcpAgent
    from vibe.acp.exceptions import InvalidRequestError
    from vibe.app_server._runtime_resources import ConfigResource
    from vibe.app_server.protocol import ConfigWriteResponse, ModelConfigWriteParams
    from vibe.app_server._model import validate_wire
    import vibe.app_server._runtime_resources as runtime_resources
    import mistralai_vibe_local_harness.vibe.adapters.mistral as mistral_adapter
    from mistralai_vibe_local_harness.protocol import (
        RustCompletionFailedEvent,
        RustLLMCallAction,
        RustModelInputUpdate,
        RustModelMessageReplace,
        RustModelToolCatalogReplace,
    )
    from mistralai_vibe_local_harness.vibe._completion import execute_completion
    from vibe.app_server._unified_harness_backend_adapter import UnifiedHarnessBackendAdapter

    if "session_only" not in ModelConfigWriteParams.model_fields:
        raise RuntimeError("Vibe's model-write API no longer supports session_only picks")
    if not hasattr(ConfigResource, "write_model") or not hasattr(VibeAcpAgent, "ext_method"):
        raise RuntimeError("Vibe 3.2.1 private ACP hooks do not match the reviewed contract")

    original_mistral = mistral_adapter.Mistral

    class _ChatProxy:
        def __init__(self, chat: Any) -> None:
            self._chat = chat

        def __getattr__(self, name: str) -> Any:
            method = getattr(self._chat, name)
            if name not in {"stream_async", "complete_async"}:
                return method

            async def call(*args: Any, **kwargs: Any) -> Any:
                choice = _TOOL_CHOICE.get()
                if choice is not _NO_TOOL_CHOICE:
                    kwargs["tool_choice"] = choice
                return await method(*args, **kwargs)

            return call

    class _ClientProxy:
        def __init__(self, client: Any) -> None:
            self._client = client

        @property
        def chat(self) -> _ChatProxy:
            return _ChatProxy(self._client.chat)

        def __getattr__(self, name: str) -> Any:
            return getattr(self._client, name)

    def mistral_with_choice(*args: Any, **kwargs: Any) -> _ClientProxy:
        return _ClientProxy(original_mistral(*args, **kwargs))

    mistral_adapter.Mistral = mistral_with_choice

    async def write_model_session_only(
        self: Any,
        *,
        model_alias: str | None = None,
        reasoning_effort: str | None = None,
    ) -> Any:
        client = await self._connection.connect()
        params = ModelConfigWriteParams(
            session_id=self._state.session_id,
            model_alias=model_alias,
            reasoning_effort=reasoning_effort,
            session_only=True,
        )
        response = validate_wire(
            ConfigWriteResponse,
            await client.request("config/model/write", params),
        )
        if response.applied:
            self._apply_runtime(response.runtime)
        runtime_resources._raise_for_write(response)
        return response.status

    ConfigResource.write_model = write_model_session_only

    original_extension = VibeAcpAgent.ext_method

    async def reject_prompt(self: Any, *args: Any, **kwargs: Any) -> Any:
        raise InvalidRequestError("The Vibe agent loop is disabled; Hermes owns all tools and approvals")

    async def extension(self: Any, method: str, params: dict[str, Any]) -> dict[str, Any]:
        if method != METHOD:
            return await original_extension(self, method, params)
        session_id = params.get("sessionId")
        if not isinstance(session_id, str) or not session_id:
            raise InvalidRequestError("Hermes completion requires a Vibe sessionId")
        session = self._get_session(session_id)
        request_model = params.get("model")
        active_view = session.app_server.resources.config.current.active_model
        active_alias = active_view.alias
        if request_model is not None and request_model != active_alias:
            raise InvalidRequestError("Vibe did not activate the exact requested model")
        model = request_model or active_alias

        requested_effort = params.get("reasoningEffort")
        if requested_effort is not None:
            expected = "off" if requested_effort == "none" else requested_effort
            if active_view.thinking != expected:
                raise InvalidRequestError("Vibe did not activate the exact requested reasoning effort")

        server = next(
            (
                item
                for item in list(self._harness_host._servers)
                if getattr(getattr(item, "_root", None), "session_id", None) == session.id
            ),
            None,
        )
        root = getattr(server, "_root", None)
        if not isinstance(root, UnifiedHarnessBackendAdapter):
            raise InvalidRequestError("Hermes completion requires Vibe 3's Unified Harness backend")
        # Vibe 3.2.1 keeps this route on the backend adapter itself. The
        # adapter has no public adapter_config property; the exact-version
        # fence above makes this private read explicit and reviewable.
        config = getattr(root, "_adapter_config", None)
        if config is None or config.backend != "mistral" or config.provider != "mistral":
            raise InvalidRequestError("Hermes structured Vibe mode requires Vibe's Mistral backend and auth")
        if config.active_model_alias != active_alias:
            raise InvalidRequestError("Vibe's active model route does not match the ACP model selection")
        if requested_effort is not None and config.active_model.thinking != ("off" if requested_effort == "none" else requested_effort):
            raise InvalidRequestError("Vibe's active model route does not match the ACP reasoning selection")

        from hermes_vibe_acp.wire import messages_to_vibe, tool_choice_to_mistral, tools_to_vibe

        try:
            messages = messages_to_vibe(params.get("messages") or [])
            tools = tools_to_vibe(params.get("tools") or [])
            tool_choice = tool_choice_to_mistral(params.get("toolChoice"), tools)
        except (KeyError, TypeError, ValueError) as exc:
            raise InvalidRequestError(str(exc)) from exc

        temperature = params.get("temperature")
        max_tokens = params.get("maxTokens")
        if temperature is not None:
            try:
                active_route = replace(config.active_model, temperature=float(temperature))
                config = replace(config, active_model=active_route)
            except (TypeError, ValueError) as exc:
                raise InvalidRequestError("Hermes temperature must be numeric") from exc
        if max_tokens is not None:
            if not isinstance(max_tokens, int) or max_tokens <= 0:
                raise InvalidRequestError("Hermes max_tokens must be a positive integer")
            config = replace(config, agent_max_tokens=max_tokens)

        action_id = str(uuid4())
        action = RustLLMCallAction(
            action_id=action_id,
            turn_id=str(uuid4()),
            purpose="agent",
            iteration=0,
            max_iterations=1,
            model_input=RustModelInputUpdate(
                messages=RustModelMessageReplace(messages=messages),
                tool_catalog=RustModelToolCatalogReplace(tools=tools),
            ),
        )
        request_token = _TOOL_CHOICE.set(tool_choice if tool_choice is not None else _NO_TOOL_CHOICE)
        started = asyncio.get_running_loop().time()
        try:
            async def send_update(update: dict[str, Any]) -> None:
                if update["sessionUpdate"] == STREAM_RESET_UPDATE:
                    # A withdrawal is not an ACP schema update; the extension notification carries
                    # the SAME versioned name on the wire (ext_notification prefixes the "_").
                    await self.client.ext_notification(
                        STREAM_RESET_METHOD,
                        {
                            "sessionId": session.id,
                            "messageId": update["messageId"],
                            "scopes": update["scopes"],
                        },
                    )
                    return
                chunk_type = (
                    AgentMessageChunk if update["sessionUpdate"] == "agent_message_chunk"
                    else AgentThoughtChunk
                )
                await self.client.session_update(
                    session_id=session.id,
                    update=chunk_type(
                        session_update=update["sessionUpdate"],
                        message_id=update["messageId"],
                        content=TextContentBlock(type="text", text=update["text"]),
                    ),
                )

            publisher = _DeltaPublisher(send_update, action_id)
            event = await execute_completion(
                action,
                messages,
                tools,
                config,
                delta_sink=publisher if params.get("stream") else None,
            )
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            raise InvalidRequestError(f"Vibe structured completion failed: {exc}") from exc
        finally:
            _TOOL_CHOICE.reset(request_token)
        if isinstance(event, RustCompletionFailedEvent):
            return {
                "model": model,
                "error": event.error.model_dump(mode="json", exclude_none=True),
            }
        elapsed = max(0.0, asyncio.get_running_loop().time() - started)
        return {
            "model": model,
            "actionId": event.action_id,
            "completion": event.result.model_dump(mode="json", by_alias=True, exclude_none=True),
            "elapsedSeconds": elapsed,
        }

    VibeAcpAgent.prompt = reject_prompt
    VibeAcpAgent.ext_method = extension

    async def deny_mcp_servers(self: Any, *args: Any, **kwargs: Any) -> Any:
        if kwargs.get("mcp_servers"):
            raise InvalidRequestError("Hermes structured Vibe sessions do not accept ACP MCP servers")
        kwargs["mcp_servers"] = []
        return await original_create_session(self, *args, **kwargs)

    original_create_session = VibeAcpAgent._create_session
    VibeAcpAgent._create_session = deny_mcp_servers


def main() -> None:
    from vibe.acp.entrypoint import main as vibe_main

    if not any(flag in __import__("sys").argv[1:] for flag in ("--setup", "--help", "-h", "--version", "-v")):
        install()
    vibe_main()
