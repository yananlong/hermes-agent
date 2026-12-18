"""Loss-aware conversion between Hermes Chat Completions and Vibe 3's Rust protocol."""

from __future__ import annotations

import base64
import binascii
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
            if item.get("type") == "image_url":
                raise UnsupportedPayload(
                    f"Vibe ACP cannot carry an image in a {label} message; "
                    "only user and tool messages accept images"
                )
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


def _image_part(item: Mapping[str, Any], label: str) -> dict[str, Any]:
    """One Hermes ``image_url`` part as a Vibe image block, refusing what it cannot carry.

    Vibe's block carries bare base64 and a mime type; the adapter builds the
    ``data:<mime>;base64,<data>`` URL itself. A remote URL is therefore not a value this
    wire can represent, and fetching it here would be an unrequested data egress.
    """
    _reject_fields(item, {"type", "image_url"}, f"{label} image part")
    raw = item.get("image_url")
    detail = None
    if isinstance(raw, Mapping):
        _reject_fields(raw, {"url", "detail"}, f"{label} image part")
        url, detail = raw.get("url"), raw.get("detail")
    else:
        url = raw
    if detail is not None and not isinstance(detail, str):
        raise UnsupportedPayload(f"Vibe ACP image {label} part detail must be a string")
    if not isinstance(url, str) or not url:
        raise UnsupportedPayload(f"Vibe ACP image {label} part requires a non-empty image URL")
    if url.startswith(("http://", "https://")):
        raise UnsupportedPayload(
            f"Vibe ACP cannot carry a remote image URL in {label} content: "
            "remote URL not supported; pass the image as a data URL or a local file"
        )
    if not url.startswith("data:"):
        raise UnsupportedPayload(
            f"Vibe ACP image {label} parts must be base64 data URLs "
            "(data:<mime>;base64,<payload>); other URL schemes are not supported"
        )
    header, separator, payload = url.partition(",")
    if not separator:
        raise UnsupportedPayload(
            f"Vibe ACP image {label} data URL is malformed: it has no comma before its payload"
        )
    media_type, *parameters = header[len("data:"):].split(";")
    if (
        not media_type.lower().startswith("image/")
        or len(media_type) <= len("image/")
        or any(character.isspace() for character in media_type)
    ):
        raise UnsupportedPayload(
            f"Vibe ACP image {label} data URL must carry an image/<type> mime type; "
            f"got {media_type!r}"
        )
    if [parameter.strip().lower() for parameter in parameters] != ["base64"]:
        raise UnsupportedPayload(
            f"Vibe ACP image {label} data URLs must be base64-encoded "
            "(data:<mime>;base64,<payload>)"
        )
    try:
        decoded = base64.b64decode(payload, validate=True)
    except (binascii.Error, ValueError) as exc:
        raise UnsupportedPayload(
            f"Vibe ACP image {label} data URL payload is not valid base64"
        ) from exc
    if not decoded:
        raise UnsupportedPayload(f"Vibe ACP image {label} data URL payload is empty")
    return {"type": "image", "data": payload, "mime_type": media_type}


def _content_parts(content: Any, label: str, *, allow_images: bool) -> list[dict[str, Any]]:
    """Validated parts in order; a text-only content keeps the old single-part shape."""
    if content is None:
        return [{"type": "text", "text": ""}]
    if isinstance(content, str):
        return [{"type": "text", "text": content}]
    if isinstance(content, Mapping):
        content = [content]
    if not isinstance(content, list):
        raise UnsupportedPayload(f"Unsupported {label} content: {type(content).__name__}")
    parts: list[dict[str, Any]] = []
    for part in content:
        if isinstance(part, str):
            parts.append({"type": "text", "text": part})
            continue
        item = _mapping(part, f"{label} content part")
        kind = item.get("type")
        if kind == "image_url":
            if not allow_images:
                raise UnsupportedPayload(
                    f"Vibe ACP cannot carry an image in a {label} message; "
                    "only user and tool messages accept images"
                )
            parts.append(_image_part(item, label))
            continue
        _reject_fields(item, {"type", "text"}, f"{label} content part")
        if kind != "text" or not isinstance(item.get("text"), str):
            raise UnsupportedPayload(
                f"Vibe ACP supports text and image {label} content; got {kind!r}"
            )
        parts.append({"type": "text", "text": item["text"]})
    if not parts:
        parts.append({"type": "text", "text": ""})
    return parts


def _message_content(content: Any, label: str, *, allow_images: bool) -> list[dict[str, Any]]:
    """Message content list: image parts keep their order, text-only stays byte-identical."""
    parts = _content_parts(content, label, allow_images=allow_images)
    if any(part["type"] == "image" for part in parts):
        return parts
    return [{"type": "text", "text": "".join(part["text"] for part in parts)}]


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


def normalized_messages(rows: list[Any]) -> list[dict[str, Any]]:
    """Validate in Hermes and describe the Vibe messages using plain JSON values."""
    out: list[dict[str, Any]] = []
    call_names: dict[str, str] = {}
    result_ids: set[str] = set()
    for index, raw_row in enumerate(rows):
        row = _mapping(raw_row, f"message {index}")
        role = row.get("role")
        content = row.get("content")
        if role in ("system", "developer"):  # health: allow HX011 -- one validated shape per role; a table would not simplify the per-role field checks
            _reject_fields(row, {"role", "content"}, f"{role} message")
            out.append({"role": "system", "content": _message_content(content, str(role), allow_images=False)})
        elif role == "user":
            _reject_fields(row, {"role", "content"}, "user message")
            out.append({"role": "user", "content": _message_content(content, "user", allow_images=True)})
        elif role == "assistant":
            _reject_fields(
                row,
                {"role", "content", "reasoning_content", "reasoning", "reasoning_details", "function_call", "tool_calls"},
                "assistant message",
            )
            parts: list[Any] = []
            text = _text(content, "assistant")
            if text:
                parts.append({"type": "text", "text": text})
            reasoning = row.get("reasoning_content") or row.get("reasoning")
            if reasoning:
                if not isinstance(reasoning, str):
                    raise UnsupportedPayload("Vibe ACP accepts plain-text assistant reasoning only")
                parts.append({"type": "reasoning", "content": [{"type": "text", "text": reasoning}]})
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
                if call_id in call_names:
                    # Results are matched to calls by id alone; a repeated id would make the
                    # later call rename the earlier call's result ("terminal" executing the
                    # delegate_task output). Fail closed instead of guessing which call it is.
                    raise UnsupportedPayload(
                        f"Assistant tool call id {call_id!r} appears more than once in the history"
                    )
                raw_args, value = _json_object(function.get("arguments", "{}"), f"Tool {name!r}")
                parts.append({
                    "type": "tool_call", "id": call_id, "name": name,
                    "arguments": {"type": "json", "raw": raw_args, "value": value},
                })
                call_names[call_id] = name
            if not parts:
                parts.append({"type": "text", "text": ""})
            out.append({"role": "assistant", "content": parts})
        elif role == "tool":
            out.append(_tool_result(row, content, call_names, result_ids))
        else:
            raise UnsupportedPayload(f"Unsupported Hermes message role: {role!r}")
    if not out:
        raise UnsupportedPayload("Hermes request has no messages")
    return out


def _tool_result(
    row: Mapping[str, Any], content: Any, call_names: dict[str, str], result_ids: set[str],
) -> dict[str, Any]:
    """One validated tool result, paired with the single call in this history that asked for it.

    Vibe matches a result to a call by id alone, so the id has to name a call here and name it
    only once. Both refusals matter: a result the history never asked for (a pruned call, or a
    wire id that hashed onto nothing) would reach the model as some live call's output, and a
    second result for one call hands it two outcomes with no way to tell which is authoritative.
    A host-supplied ``name`` cannot stand in for the missing call — that is exactly how the
    stray result used to be adopted by the live call it collided with.
    """
    _reject_fields(row, {"role", "content", "name", "tool_call_id", "is_error"}, "tool result")
    call_id = row.get("tool_call_id")
    if not isinstance(call_id, str) or not call_id:
        raise UnsupportedPayload("Tool results require a tool_call_id")
    if "is_error" in row and not isinstance(row["is_error"], bool):
        raise UnsupportedPayload("Tool result is_error must be a boolean")
    if call_id not in call_names:
        raise UnsupportedPayload(f"Tool result {call_id!r} has no matching assistant tool call")
    if call_id in result_ids:
        raise UnsupportedPayload(f"Tool result id {call_id!r} appears more than once in the history")
    name = row.get("name")
    if name and name != call_names[call_id]:
        raise UnsupportedPayload(f"Tool result {call_id!r} names a different function than its call")
    result_ids.add(call_id)
    return {
        "role": "tool", "tool_call_id": call_id, "name": call_names[call_id],
        "outcome": "failure" if row.get("is_error") is True else "success",
        "content": _message_content(content, "tool result", allow_images=True),
    }


def messages_to_vibe(rows: list[Any]) -> list[Any]:
    """Construct native Vibe protocol objects inside Vibe's subprocess only."""
    from mistralai_vibe_local_harness.protocol import (
        RustAssistantMessage, RustSystemMessage, RustToolMessage, RustUserMessage,
    )

    kinds = {
        "system": RustSystemMessage, "user": RustUserMessage,
        "assistant": RustAssistantMessage, "tool": RustToolMessage,
    }
    return [kinds[row["role"]].model_validate(row) for row in normalized_messages(rows)]


def normalized_tools(rows: list[Any] | None) -> list[dict[str, Any]]:
    """Validate Hermes tool definitions without importing Vibe."""

    out: list[dict[str, Any]] = []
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
        out.append({"name": name, "description": description, "parameters": dict(parameters)})
    return out


def tools_to_vibe(rows: list[Any] | None) -> list[Any]:
    """Construct native Vibe tool definitions inside Vibe's subprocess only."""
    from mistralai_vibe_local_harness.protocol import RustToolDefinition

    return [RustToolDefinition.model_validate(row) for row in normalized_tools(rows)]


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
        tool_names = {tool.get("name") if isinstance(tool, Mapping) else tool.name for tool in tools}
        if not isinstance(name, str) or name not in tool_names:
            raise UnsupportedPayload("Named tool choice must reference a supplied Hermes tool")
        return {"type": "function", "function": {"name": name}}
    raise UnsupportedPayload(f"Unsupported Hermes tool_choice: {choice!r}")


def result_to_openai(event: Any, model: str, *, stream: bool = False) -> Any:
    """Validate the JSON ACP result without importing Vibe's native protocol."""
    envelope = _mapping(event, "completion event")
    if envelope.get("type") == "completion_failed":
        error = _mapping(envelope.get("error"), "completion error")
        raise RuntimeError(f"Vibe structured completion failed: {error.get('message')}")
    result = _mapping(envelope.get("result"), "completion result")
    parts = result.get("parts")
    if not isinstance(parts, list):
        raise UnsupportedPayload("Vibe completion parts must be a list")
    text_parts: list[str] = []
    reasoning_parts: list[str] = []
    calls: list[Any] = []
    for raw_part in parts:
        part = _mapping(raw_part, "completion part")
        kind = part.get("type")
        if kind == "text":
            if not isinstance(part.get("text"), str):
                raise UnsupportedPayload("Vibe completion text must be a string")
            text_parts.append(part["text"])
        elif kind == "reasoning":
            content = part.get("content")
            if not isinstance(content, list):
                raise UnsupportedPayload("Vibe reasoning content must be a list")
            for raw_item in content:
                item = _mapping(raw_item, "reasoning content")
                if item.get("type") not in {"text", "summary"}:
                    raise UnsupportedPayload("Vibe returned redacted reasoning that Hermes cannot replay")
                if not isinstance(item.get("text"), str):
                    raise UnsupportedPayload("Vibe reasoning text must be a string")
                reasoning_parts.append(item["text"])
        elif kind == "tool_call":
            name, call_id, raw_args = part.get("name"), part.get("id"), part.get("arguments_json")
            if not isinstance(call_id, str) or not call_id or not isinstance(name, str) or not name:
                raise RuntimeError("Vibe returned a tool call without an ID or function name")
            if not isinstance(raw_args, str):
                raise RuntimeError(f"Vibe returned invalid arguments for tool {name!r}")
            try:
                args = json.loads(raw_args)
            except ValueError as exc:
                raise RuntimeError(f"Vibe returned invalid arguments for tool {name!r}") from exc
            if not isinstance(args, dict):
                raise RuntimeError(f"Vibe returned non-object arguments for tool {name!r}")
            calls.append(NS(
                id=call_id,
                call_id=call_id,
                type="function",
                function=NS(name=name, arguments=raw_args),
            ))
        else:
            raise UnsupportedPayload(f"Vibe returned unsupported completion part {kind!r}")
    raw_usage = _mapping(result.get("usage"), "completion usage")
    counts = {}
    for name in ("input_tokens", "output_tokens", "total_tokens", "cached_input_tokens", "reasoning_tokens", "cache_write_tokens"):
        value = raw_usage.get(name, 0) if name not in {"input_tokens", "output_tokens", "total_tokens"} else raw_usage.get(name)
        if not isinstance(value, int) or isinstance(value, bool) or value < 0:
            raise UnsupportedPayload(f"Vibe completion usage {name} must be a non-negative integer")
        counts[name] = value
    usage = NS(
        prompt_tokens=counts["input_tokens"],
        completion_tokens=counts["output_tokens"],
        total_tokens=counts["total_tokens"],
        prompt_tokens_details=NS(cached_tokens=counts["cached_input_tokens"]),
        completion_tokens_details=NS(reasoning_tokens=counts["reasoning_tokens"]),
        cache_write_tokens=counts["cache_write_tokens"],
    )
    finish = {
        "tool_call": "tool_calls",
        "length": "length",
        "content_filter": "content_filter",
        "other": "stop",
        "stop": "stop",
    }.get(result.get("finish_reason"))
    if finish is None:
        raise RuntimeError(f"Vibe returned unsupported finish reason {result.get('finish_reason')!r}")
    message = NS(
        content="".join(text_parts) or None,
        reasoning_content="".join(reasoning_parts) or None,
        reasoning="".join(reasoning_parts) or None,
        reasoning_details=None,
        tool_calls=calls or None,
    )
    response = NS(
        id=f"chatcmpl-vibe-{envelope.get('action_id') or 'vibe-wire'}",
        object="chat.completion",
        model=model,
        usage=usage,
        choices=[NS(index=0, message=message, finish_reason=finish)],
    )
    if not stream:
        return response
    from agent.acp_openai_bridge import completion_to_stream_chunks

    return completion_to_stream_chunks(response)
