"""Reference limits: the in-memory store models no native-tool link (Codex / Claude / Mistral).

A linked row is a pointer whose transcript lives in the native tool's own store, and the sqlite
backend is the one that speaks to it: a link has a real native thread to read, a workspace to claim,
and a display overlay to persist beside it. The in-memory reference has none of those, but the
assembled handle still presents the declared door — ``SessionRepository`` names these verbs for
every backend — so each verb refuses with the typed ``CapabilityUnsupported`` instead of being
absent (a missing attribute is an AttributeError, not a contract answer).
"""

from __future__ import annotations

from typing import Optional

from persistence import CapabilityUnsupported, JsonValue, SessionId
from persistence.conversation.sessions import NewSession

__all__ = ["SessionLinkedMixin"]

CAPABILITY = "sessions.native_link"


class SessionLinkedMixin:
    """The ``SessionRepository`` verbs that only a backend with a native store can answer."""

    def link_codex_session(self, spec: NewSession, title: str, thread_id: str) -> tuple[SessionId, bool]:
        """Refused: the reference has no Codex store to point at."""
        raise CapabilityUnsupported(CAPABILITY)

    def link_foreign_session(self, spec: NewSession, title: str, *, flag: str, id_key: str,
                             native_id: str, fallback_title: str) -> tuple[SessionId, bool]:
        """Refused: the reference has no native store to point at."""
        raise CapabilityUnsupported(CAPABILITY)

    def save_linked_codex_display_overlay(
        self, session_id: SessionId, thread_id: str, turn_id: str, *,
        final_text: Optional[str], held: bool, platform: str,
    ) -> bool:
        """Refused: no native thread binding exists here to record a decision against."""
        raise CapabilityUnsupported(CAPABILITY)

    def load_linked_codex_display_overlays(
        self, session_id: SessionId, thread_id: str, turn_ids: list[str],
    ) -> dict[str, dict[str, JsonValue]]:
        """Refused: no native thread binding exists here to read decisions from."""
        raise CapabilityUnsupported(CAPABILITY)

    def claim_linked_codex_workspace_change(self, session_id: SessionId, intent: dict[str, JsonValue]) -> bool:
        """Refused: no native thread can move the workspace of a reference row."""
        raise CapabilityUnsupported(CAPABILITY)

    def finish_linked_codex_workspace_change(
        self, session_id: SessionId, intent: dict[str, JsonValue], cwd: str,
        git_branch: Optional[str] = None, git_repo_root: Optional[str] = None,
    ) -> Optional[int]:
        """Refused: no native thread can move the workspace of a reference row."""
        raise CapabilityUnsupported(CAPABILITY)

    def clear_linked_codex_workspace_change(self, session_id: SessionId, intent: dict[str, JsonValue]) -> bool:
        """Refused: no native thread can move the workspace of a reference row."""
        raise CapabilityUnsupported(CAPABILITY)
