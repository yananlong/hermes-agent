"""Provider-neutral withdrawal of a streamed attempt (``_hermes/v1/stream_reset``).

The ACP hop sends the event as an extension notification; the OpenAI hop carries it as a delta
attribute. This module owns the versioned payload and the accumulator resets. It deliberately
imports no SDK types, so the auxiliary hot path can import it without paying for the OpenAI client.
"""

from __future__ import annotations

from types import SimpleNamespace
from typing import Any

from agent.errors import StreamResetError

# Versioned stream-withdrawal event shared by ACP providers and their consumers. The name is
# the protocol: a consumer that sees any other ``name`` refuses rather than guessing.
STREAM_RESET_NAME = "_hermes/v1/stream_reset"
STREAM_RESET_SCOPES = ("text", "reasoning")


def build_stream_reset_chunk(
    model: str, *, message_id: str | None = None, scopes: tuple[str, ...] = STREAM_RESET_SCOPES,
) -> SimpleNamespace:
    """OpenAI-shaped chunk asking a consumer to discard this message's streamed output.

    Deliberately a data chunk (``choices[0].delta``) so every existing chunk loop sees it; the
    payload rides a dedicated attribute, never ``content``, so a consumer that cannot reset can
    refuse it instead of printing a marker as assistant text.
    """
    delta = SimpleNamespace(
        role=None, content=None, tool_calls=None, refusal=None,
        hermes_stream_reset={
            "name": STREAM_RESET_NAME, "messageId": message_id, "scopes": list(scopes),
        },
    )
    return SimpleNamespace(
        choices=[SimpleNamespace(index=0, delta=delta, finish_reason=None)], model=model, usage=None,
    )


def _reset_payload_mapping(payload: Any) -> dict[str, Any]:
    """JSON object or the relay's decoded namespace → a plain mapping."""
    if isinstance(payload, dict):
        return payload
    if isinstance(payload, (str, bytes)) or payload is None:
        return {}
    return {key: getattr(payload, key) for key in ("name", "messageId", "scopes") if hasattr(payload, key)}


def validate_stream_reset(payload: Any) -> dict[str, Any]:
    """Validate one withdrawal payload → ``{messageId, scopes}``; an unknown name/scope is fatal.

    A newer protocol version must fail closed rather than have an old consumer half-apply it.
    """
    payload = _reset_payload_mapping(payload)
    if not payload:
        raise StreamResetError(f"Malformed ACP stream reset payload: {payload!r}")
    name = payload.get("name")
    if name != STREAM_RESET_NAME:
        raise StreamResetError(
            f"Unsupported ACP stream reset {name!r}; this Hermes build speaks {STREAM_RESET_NAME!r}. "
            "Update Hermes before enabling this provider."
        )
    raw_scopes = payload.get("scopes")
    scopes = STREAM_RESET_SCOPES if raw_scopes is None else raw_scopes
    if (not isinstance(scopes, (list, tuple)) or not scopes
            or any(scope not in STREAM_RESET_SCOPES for scope in scopes)):
        raise StreamResetError(
            f"Unsupported ACP stream reset scopes {raw_scopes!r}; expected a non-empty subset of {STREAM_RESET_SCOPES}."
        )
    message_id = payload.get("messageId")
    return {
        "messageId": message_id if isinstance(message_id, str) and message_id else None,
        "scopes": tuple(dict.fromkeys(scopes)),
    }


def stream_reset_from_delta(delta: Any) -> dict[str, Any] | None:
    """Withdrawal carried by an OpenAI-shaped delta, or None for an ordinary chunk."""
    payload = getattr(delta, "hermes_stream_reset", None)
    if payload is None:
        extra = getattr(delta, "model_extra", None)
        if isinstance(extra, dict):
            payload = extra.get("hermes_stream_reset")
    return None if payload is None else validate_stream_reset(payload)


def _withdrawn(reset: dict[str, Any], where: str) -> StreamResetError:
    return StreamResetError(
        f"Provider withdrew message {reset['messageId'] or 'unknown'} after streamed tool-call output "
        f"({where}); a tool call that was already emitted cannot be re-executed, so the retried attempt is refused."
    )


def reset_chat_stream_attempt(
    reset: dict[str, Any], *,
    tool_calls_present: bool,
    content_parts: list,
    reasoning_parts: list,
    refusal_parts: list,
    reasoning_details: list,
    detail_display_parts: list[str],
    pending_text_parts: list[str],
) -> None:
    """Empty the withdrawn scopes of one chat-completions attempt.

    Only the channels the provider named are discarded: a reasoning-only reset must keep text
    the provider still stands behind, and vice versa. A tool call already emitted is never
    withdrawn (it cannot be un-executed), so any reset after one is refused.
    """
    if tool_calls_present:
        raise _withdrawn(reset, "chat completions")
    scopes = reset["scopes"]
    if "text" in scopes:
        content_parts.clear()
        refusal_parts.clear()
        pending_text_parts.clear()
    if "reasoning" in scopes:
        reasoning_parts.clear()
        reasoning_details.clear()
        detail_display_parts.clear()


def _chunk_delta(chunk: Any) -> Any:
    choices = getattr(chunk, "choices", None) or ()
    choice = choices[0] if choices else None
    return getattr(choice, "delta", None)


def reset_aux_stream_attempt(accumulator: Any, chunk: Any) -> bool:
    """Apply a withdrawal chunk to an auxiliary stream accumulator; True when it handled one."""
    delta = _chunk_delta(chunk)
    if delta is None:
        return False
    reset = stream_reset_from_delta(delta)
    if reset is None:
        return False
    if getattr(accumulator, "tool_calls_acc", None):
        raise _withdrawn(reset, "auxiliary stream")
    scopes = reset["scopes"]
    if "text" in scopes:
        accumulator.content_parts.clear()
    if "reasoning" in scopes:
        accumulator.reasoning_parts.clear()
        accumulator.reasoning_details.clear()
    # Ungated by scope: a withdrawn attempt's billing and terminal state belong to the attempt
    # that was replaced, never to the one that is restated.
    accumulator.usage = None
    accumulator.finish_reason = None
    accumulator.resp_id = ""
    return True
