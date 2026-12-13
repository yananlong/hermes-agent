"""Discard a streamed attempt that a provider withdrew (``_hermes/v1/stream_reset``).

The wire shape and validation live in :mod:`agent.acp_openai_bridge`; this module applies a
validated withdrawal to the consumer's accumulators. Every helper is generic — no provider name
or vendor type appears here.
"""

from __future__ import annotations

from typing import Any

from agent.acp_openai_bridge import stream_reset_from_delta
from agent.errors import StreamResetError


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
    """Empty one chat-completions attempt's accumulators after the provider withdrew it."""
    if tool_calls_present:
        raise _withdrawn(reset, "chat completions")
    content_parts.clear()
    reasoning_parts.clear()
    refusal_parts.clear()
    reasoning_details.clear()
    detail_display_parts.clear()
    pending_text_parts.clear()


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
    accumulator.content_parts.clear()
    accumulator.reasoning_parts.clear()
    accumulator.reasoning_details.clear()
    accumulator.usage = None  # a withdrawn attempt's usage must not be billed
    accumulator.finish_reason = None
    accumulator.resp_id = ""
    return True
