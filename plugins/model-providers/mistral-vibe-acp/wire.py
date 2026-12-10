"""Loss-aware conversion between Hermes Chat Completions and Vibe 3's Rust protocol."""

from __future__ import annotations

import json
from collections.abc import Mapping
from types import SimpleNamespace as NS
from typing import Any


class UnsupportedPayload(ValueError):
    """The Vibe 3 completion seam cannot represent part of the Hermes request."""


def _mapping(value: Any, label: str) -> Mapping[str, Any]:
    if isinstance(value, Mapping):
        return value
    dump = getattr(value, "model_dump", None)
    if callable(dump):
        converted = dump(mode="json", exclude_none=True)
        if isinstance(converted, Mapping):
            return converted
    if hasattr(value, "__dict__"):
        return vars(value)
    raise UnsupportedPayload(f"Unsupported {label} shape: {type(value).__name__}")


def _text(content: Any, label: str) -> str:
    if content is None:
        return ""
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        chunks: list[str] = []
        for part in content:
            if isinstance(part, str):
                chunks.append(part)
                continue
            item = _mapping(part, f"{label} content part")
            _reject_fields(item, {"type", "text"}, f"{label} content part")
            if item.get("type") != "text" or not isinstance(item.get("text"), str):
                raise UnsupportedPayload(
                    f"Vibe ACP supports text-only {label} content; got {item.get('type')!r}"
                )
            chunks.append(item["text"])
        return "".join(chunks)
    if isinstance(content, Mapping) and content.get("type") == "text" and isinstance(content.get("text"), str):
        _reject_fields(content, {"type", "text"}, f"{label} content part")
        return content["text"]
    raise UnsupportedPayload(f"Unsupported {label} content: {type(content).__name__}")


def _reject_fields(row: Mapping[str, Any], allowed: set[str], label: str) -> None:
    unsupported = sorted(
        key for key, value in row.items() if key not in allowed and value is not None
    )
    if unsupported:
        raise UnsupportedPayload(
            f"Vibe ACP cannot represent {label} field(s): {', '.join(unsupported)}"
        )


def _json_object(raw: Any, label: str) -> tuple[str, dict[str, Any]]:
    if isinstance(raw, Mapping):
        value = dict(raw)
        return json.dumps(value, ensure_ascii=False, separators=(",", ":")), value
    if not isinstance(raw, str):
        raise UnsupportedPayload(f"{label} arguments must be a JSON object string")
    try:
        value = json.loads(raw)
    except (TypeError, ValueError) as exc:
        raise UnsupportedPayload(f"{label} arguments are invalid JSON") from exc
    if not isinstance(value, dict):
        raise UnsupportedPayload(f"{label} arguments must decode to a JSON object")
    return raw, value


def messages_to_vibe(rows: list[Any]) -> list[Any]:
    """Build Vibe Rust protocol messages without flattening tool calls/results."""
    from mistralai_vibe_local_harness.protocol import (
        RustAssistantMessage,
        RustJsonToolArguments,
        RustModelToolCallPart,
        RustReasoningPart,
        RustReasoningTextContent,
        RustSystemMessage,
        RustTextContentBlock,
        RustToolMessage,
        RustUserMessage,
    )

    out: list[Any] = []
    call_names: dict[str, str] = {}
    for index, raw_row in enumerate(rows):
        row = _mapping(raw_row, f"message {index}")
        role = row.get("role")
        content = row.get("content")
        if role in ("system", "developer"):
            _reject_fields(row, {"role", "content"}, f"{role} message")
            out.append(RustSystemMessage(content=[RustTextContentBlock(text=_text(content, str(role)))]))
        elif role == "user":
            _reject_fields(row, {"role", "content"}, "user message")
            out.append(RustUserMessage(content=[RustTextContentBlock(text=_text(content, "user"))]))
        elif role == "assistant":
            _reject_fields(
                row,
                {"role", "content", "reasoning_content", "reasoning", "reasoning_details", "function_call", "tool_calls"},
                "assistant message",
            )
            parts: list[Any] = []
            text = _text(content, "assistant")
            if text:
                parts.append(RustTextContentBlock(text=text))
            reasoning = row.get("reasoning_content") or row.get("reasoning")
            if reasoning:
                if not isinstance(reasoning, str):
                    raise UnsupportedPayload("Vibe ACP accepts plain-text assistant reasoning only")
                parts.append(RustReasoningPart(content=[RustReasoningTextContent(text=reasoning)]))
            if row.get("reasoning_details") is not None:
                raise UnsupportedPayload("Vibe ACP cannot replay Hermes reasoning_details")
            if row.get("function_call") is not None:
                raise UnsupportedPayload("Legacy assistant function_call messages are unsupported")
            for call_index, raw_call in enumerate(row.get("tool_calls") or []):
                call = _mapping(raw_call, f"assistant tool call {call_index}")
                _reject_fields(call, {"id", "type", "function"}, "assistant tool call")
                function = _mapping(call.get("function"), f"assistant tool call {call_index} function")
                _reject_fields(function, {"name", "arguments"}, "assistant function call")
                call_id, name = call.get("id"), function.get("name")
                if not isinstance(call_id, str) or not call_id or not isinstance(name, str) or not name:
                    raise UnsupportedPayload("Assistant tool calls require non-empty IDs and function names")
                raw_args, value = _json_object(function.get("arguments", "{}"), f"Tool {name!r}")
                parts.append(RustModelToolCallPart(
                    id=call_id,
                    name=name,
                    arguments=RustJsonToolArguments(raw=raw_args, value=value),
                ))
                call_names[call_id] = name
            if not parts:
                parts.append(RustTextContentBlock(text=""))
            out.append(RustAssistantMessage(content=parts))
        elif role == "tool":
            _reject_fields(
                row,
                {"role", "content", "name", "tool_call_id", "is_error"},
                "tool result",
            )
            call_id = row.get("tool_call_id")
            if not isinstance(call_id, str) or not call_id:
                raise UnsupportedPayload("Tool results require a tool_call_id")
            if "is_error" in row and not isinstance(row["is_error"], bool):
                raise UnsupportedPayload("Tool result is_error must be a boolean")
            name = row.get("name") or call_names.get(call_id)
            if not isinstance(name, str) or not name:
                raise UnsupportedPayload(f"Tool result {call_id!r} has no matching assistant tool call")
            if call_id in call_names and name != call_names[call_id]:
                raise UnsupportedPayload(f"Tool result {call_id!r} names a different function than its call")
            out.append(RustToolMessage(
                tool_call_id=call_id,
                name=name,
                outcome="failure" if row.get("is_error") is True else "success",
                content=[RustTextContentBlock(text=_text(content, "tool result"))],
            ))
        else:
            raise UnsupportedPayload(f"Unsupported Hermes message role: {role!r}")
    if not out:
        raise UnsupportedPayload("Hermes request has no messages")
    return out


def tools_to_vibe(rows: list[Any] | None) -> list[Any]:
    from mistralai_vibe_local_harness.protocol import RustToolDefinition

    out: list[Any] = []
    names: set[str] = set()
    for index, raw_tool in enumerate(rows or []):
        tool = _mapping(raw_tool, f"tool {index}")
        _reject_fields(tool, {"type", "function"}, f"tool {index}")
        if tool.get("type") != "function":
            raise UnsupportedPayload(f"Unsupported Hermes tool type: {tool.get('type')!r}")
        function = _mapping(tool.get("function"), f"tool {index} function")
        _reject_fields(function, {"name", "description", "parameters"}, f"tool {index} function")
        name, description = function.get("name"), function.get("description", "")
        parameters = function.get("parameters")
        if not isinstance(name, str) or not name or name in names:
            raise UnsupportedPayload("Hermes tools require unique non-empty function names")
        if not isinstance(description, str) or not isinstance(parameters, Mapping):
            raise UnsupportedPayload(f"Tool {name!r} needs a description and JSON Schema parameters")
        names.add(name)
        out.append(RustToolDefinition(name=name, description=description, parameters=dict(parameters)))
    return out


def tool_choice_to_mistral(choice: Any, tools: list[Any]) -> Any:
    """Map supported Chat Completions choices to the Mistral SDK's structured field."""
    if choice is None:
        return None
    if choice in ("auto", "none"):
        return choice
    if choice in ("required", "any"):
        if not tools:
            raise UnsupportedPayload("Required tool choice needs at least one Hermes tool")
        return "any"
    if isinstance(choice, Mapping):
        _reject_fields(choice, {"type", "function"}, "tool_choice")
        kind = choice.get("type")
        function = choice.get("function")
    else:
        mapped = _mapping(choice, "tool_choice")
        _reject_fields(mapped, {"type", "function"}, "tool_choice")
        kind, function = mapped.get("type"), mapped.get("function")
    if kind == "function" and isinstance(function, Mapping):
        _reject_fields(function, {"name"}, "named tool_choice function")
        name = function.get("name")
        if not isinstance(name, str) or name not in {tool.name for tool in tools}:
            raise UnsupportedPayload("Named tool choice must reference a supplied Hermes tool")
        return {"type": "function", "function": {"name": name}}
    raise UnsupportedPayload(f"Unsupported Hermes tool_choice: {choice!r}")


def result_to_openai(event: Any, model: str, *, stream: bool = False) -> Any:
    from mistralai_vibe_local_harness.protocol import (
        RustCompletionFailedEvent,
        RustCompletionResultToolCallPart,
        RustReasoningPart,
        RustTextContentBlock,
    )

    if isinstance(event, RustCompletionFailedEvent) or getattr(event, "type", None) == "completion_failed":
        raise RuntimeError(f"Vibe structured completion failed: {event.error.message}")
    result = event.result
    text_parts: list[str] = []
    reasoning_parts: list[str] = []
    calls: list[Any] = []
    for part in result.parts:
        if isinstance(part, RustTextContentBlock):
            text_parts.append(part.text)
        elif isinstance(part, RustReasoningPart):
            for item in part.content:
                if item.type not in {"text", "summary"}:
                    raise UnsupportedPayload("Vibe returned redacted reasoning that Hermes cannot replay")
                reasoning_parts.append(item.text)
        elif isinstance(part, RustCompletionResultToolCallPart):
            try:
                args = json.loads(part.arguments_json)
            except ValueError as exc:
                raise RuntimeError(f"Vibe returned invalid arguments for tool {part.name!r}") from exc
            if not isinstance(args, dict):
                raise RuntimeError(f"Vibe returned non-object arguments for tool {part.name!r}")
            if not part.id or not part.name:
                raise RuntimeError("Vibe returned a tool call without an ID or function name")
            calls.append(NS(
                id=part.id,
                call_id=part.id,
                type="function",
                function=NS(name=part.name, arguments=part.arguments_json),
            ))
        else:
            raise UnsupportedPayload(f"Vibe returned unsupported completion part {part.type!r}")
    raw_usage = result.usage
    usage = NS(
        prompt_tokens=raw_usage.input_tokens,
        completion_tokens=raw_usage.output_tokens,
        total_tokens=raw_usage.total_tokens,
        prompt_tokens_details=NS(cached_tokens=raw_usage.cached_input_tokens),
        completion_tokens_details=NS(reasoning_tokens=raw_usage.reasoning_tokens),
        cache_write_tokens=raw_usage.cache_write_tokens,
    )
    finish = {
        "tool_call": "tool_calls",
        "length": "length",
        "content_filter": "content_filter",
        "other": "stop",
        "stop": "stop",
    }.get(result.finish_reason)
    if finish is None:
        raise RuntimeError(f"Vibe returned unsupported finish reason {result.finish_reason!r}")
    message = NS(
        content="".join(text_parts) or None,
        reasoning_content="".join(reasoning_parts) or None,
        reasoning="".join(reasoning_parts) or None,
        reasoning_details=None,
        tool_calls=calls or None,
    )
    response = NS(
        id=f"chatcmpl-vibe-{event.action_id}",
        object="chat.completion",
        model=model,
        usage=usage,
        choices=[NS(index=0, message=message, finish_reason=finish)],
    )
    if not stream:
        return response
    from agent.acp_openai_bridge import completion_to_stream_chunks

    return completion_to_stream_chunks(response)
