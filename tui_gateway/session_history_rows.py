"""Display-row projection of ``session_history._history_to_messages``: the compact rows a client
renders for stored conversation history — tool rows, ordinary rows and the display-only identity
and classification fields they carry.

Bodies are rebound onto server.py's globals at install time (``method_ctx.bind_module``), so they use
server helpers bare; the parent's ``register()`` installs this module.
"""

from __future__ import annotations

from typing import Any, Mapping

from agent.prompt_builder import STEER_DISPLAY_KIND
from tui_gateway.display_bounds import bounded_display_metadata, bounded_display_text

_HISTORY_ASSISTANT_DETAIL_KEYS = (
    "reasoning",
    "reasoning_content",
    "reasoning_details",
    "codex_reasoning_items",
    "codex_message_items",
)

# Opening of the crash-recovery note synthesized by _auto_continue_note; matched (not just built) for
# rows persisted before display typing existed and for the messaging gateway's twin note.
_AUTO_CONTINUE_NOTE_PREFIX = "[System note: Your previous turn was interrupted mid-run"


def _bridged_tool_labels(name: str, args: dict) -> list[dict]:
    from agent.display import tool_labels_for_call

    return [label.as_payload() for label in tool_labels_for_call(name, args)]


def _codex_native_history_row(message: dict) -> bool:
    """Recognize both live projections and native markers restored from the message DB."""
    if message.get("codex_native") is True:
        return True
    metadata = message.get("display_metadata")
    return isinstance(metadata, dict) and metadata.get("codex_native") is True


def _codex_native_row_identity(message: dict) -> str | None:
    """Return a bounded native identity only for a row marked as Codex history."""
    if not _codex_native_history_row(message):
        return None
    row_id = message.get("codex_native_row_id")
    return (row_id if isinstance(row_id, str) and row_id.startswith("codex:")
            and 6 < len(row_id) <= 128 else None)


def _copy_codex_native_row_identity(message: dict, projected: dict) -> None:
    row_id = _codex_native_row_identity(message)
    if row_id is not None:
        projected["codex_native_row_id"] = row_id


def _display_row_identity(m: dict, msg: dict) -> None:
    """Copy the display-only identity fields a paging/reaction client keys its rows by.

    Neither field is a Hermes row: ``row_id`` addresses a persisted message (reactions, rewind) and
    ``codex_native_row_id`` addresses a row inside a native Codex thread. Both are display-only and
    never fed back into model context. A paging client needs the native one because a native page
    has no ``row_id`` at all.
    """
    if m.get("_row_id") is not None:
        msg["row_id"] = m["_row_id"]
    _copy_codex_native_row_identity(m, msg)


def _skill_scaffold_projection(content_text: str) -> str:
    """The invocation a slash-skill-expanded turn came from, else "" — UIs render ``/work fix the leak``."""
    from session_rules.turns import describe_skill_invocation

    return describe_skill_invocation(content_text, separator=" ") or ""


def _legacy_display_kind(role: str, text: str) -> str | None:
    """Display type of a synthetic row persisted untyped: new rows are typed at turn start (``persist_user_display_kind``);
    this prefix sniff migrates rows already on disk (a turn killed mid-run never reached the stamp)."""
    # Imported functions are not rebound onto server.py (method_ctx.bind_module): import here.
    from agent.turn_failure_copy import untyped_failed_turn_display_kind

    if failed_turn := untyped_failed_turn_display_kind(role, text):
        return failed_turn
    return "auto_continue" if role == "user" and text.lstrip().startswith(_AUTO_CONTINUE_NOTE_PREFIX) else None


def _is_correction_row(message: Mapping[str, Any]) -> bool:
    """Whether a stored user row is an accepted mid-turn correction, not an ordinary prompt.

    Identity, not wording: a steer row is typed ``display_kind="steer"``, and a redirect row
    carries the interrupted-response scaffold only in its model-facing ``api_content``
    sidecar. A resuming client may suppress its journal copy only against these rows —
    comparing text alone mistakes an opening prompt that repeats the correction's words
    for the correction's own durable row."""
    if message.get("role") != "user":
        return False
    if message.get("display_kind") == STEER_DISPLAY_KIND:
        return True
    api_content = message.get("api_content")
    if not isinstance(api_content, str):
        return False
    from agent.conversation_loop import _INTERRUPT_SCAFFOLD_MARKER
    return _INTERRUPT_SCAFFOLD_MARKER in api_content


def project_tool_row(message: dict, tool_call_args: dict, *, include_tool_results: bool, tool_ctx) -> dict:
    """One stored ``role == "tool"`` message as its compact display row."""
    tc_name, tc_args = tool_call_args.get(message.get("tool_call_id") or "", (None, None))
    name = tc_name or message.get("tool_name") or "tool"
    args = tc_args or {}
    codex_native = _codex_native_history_row(message)
    # `context` is an 80-char preview; ship args so a full-call renderer isn't truncated.
    labels = _bridged_tool_labels(name, args)
    projected = {"role": "tool", "name": name, "context": tool_ctx(name, args),
                 # Edit and settled clarify cards need the original result; other tool outputs
                 # remain omitted from this compact display projection. Codex's linked
                 # history is a native transcript read, so preserve its result content
                 # for the tool-call part renderer without widening ordinary history.
                 **({"content": message.get("content")} if (
                     include_tool_results
                     or name in {"write_file", "patch", "skill_manage", "clarify"}
                     or (codex_native and "content" in message
                         and message.get("content") is not None)
                 ) else {}),
                 **{key: message[key] for key in ("tool_call_id", "timestamp", "display_metadata")
                    if message.get(key) is not None},
                 **({"args": args} if args else {}), **({"labels": labels} if labels else {})}
    # Tool rows take this early-return path before the ordinary row identity projection.
    _copy_codex_native_row_identity(message, projected)
    return projected


def project_display_row(message: dict, role: str, content_text: str) -> dict | None:
    """One stored non-tool history row as its display row; None when it has no content to show."""
    # Verified native images already projected as refs; bound every remaining inline payload
    # (including captions, withheld prompts and /steer text) before emitting the display row.
    content_text = bounded_display_text(content_text)
    # Assistant detail sidecars can carry the only visible reply or reasoning after resume/reload.
    has_assistant_detail = role == "assistant" and (
        any(message.get(key) for key in _HISTORY_ASSISTANT_DETAIL_KEYS)
        or (_codex_native_history_row(message) and bool(message.get("tool_calls")))
    )
    if not content_text.strip() and not has_assistant_detail:
        return None
    msg = {"role": role, "text": content_text}
    # Authoring time (Unix seconds) for display.timestamps; display-only.
    # Display-only: never fed back into model context. See #41531.
    ts = message.get("timestamp")
    if isinstance(ts, (int, float)) and ts > 0:
        msg["timestamp"] = float(ts)
    # Durable row identity (_rows_to_conversation); reactions etc. address persisted messages by it.
    # A native (linked Codex) row's identity inside its own thread rides the same helper.
    _display_row_identity(message, msg)
    # A user turn shows its skill invocation, never the expanded body (rewind re-sends by ordinal).
    invocation = _skill_scaffold_projection(content_text) if role == "user" else ""
    if invocation:
        msg.update(text=invocation, display_kind="skill_invocation")
    if role == "assistant":
        msg.update((key, message[key]) for key in _HISTORY_ASSISTANT_DETAIL_KEYS if message.get(key) is not None)
        # Native Codex tool-call rows are history display data, not active Hermes requests.
        # Keep their ordinary OpenAI shape for the transcript renderer only.
        if _codex_native_history_row(message) and message.get("tool_calls"):
            msg["tool_calls"] = message["tool_calls"]
    # Display-only timeline metadata (model switches, delegation events).
    display_kind = message.get("display_kind") or _legacy_display_kind(role, content_text)
    if display_kind:
        msg["display_kind"] = display_kind
    if message.get("display_metadata"):
        msg["display_metadata"] = bounded_display_metadata(message["display_metadata"])
    # Display-only identity for an accepted mid-turn correction's durable row. A
    # resuming client uses it (never the wording) to avoid painting the journal's
    # still-open copy of the same correction a second time.
    if role == "user" and _is_correction_row(message):
        msg["correction"] = True
    return msg


def register(server) -> None:
    """Publish this module's helpers onto ``server``, rebound to its globals."""
    from .method_ctx import bind_module

    bind_module(globals(), server)
