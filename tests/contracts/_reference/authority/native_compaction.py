"""Reference limits: the in-memory store models no native Codex compaction or native workspace move.

``SessionRuntimeRepository`` names these verbs for every backend because the sqlite backend owns a
real native thread, its durable request identity and its recovery record. The in-memory reference
has no native thread, so each verb refuses with the typed ``CapabilityUnsupported`` rather than
being absent (a missing attribute is an AttributeError, not a contract answer).
"""

from __future__ import annotations

from typing import Any, Mapping, Optional

from persistence import CapabilityUnsupported

__all__ = ["NativeCompactionMixin"]

CAPABILITY = "runtime.native_codex_compaction"


class NativeCompactionMixin:
    """The ``SessionRuntimeRepository`` verbs that only a backend with a native store can answer."""

    def mutate_cold_linked_workspace(
        self, epoch: int, request: Any, *, thread_id: str,
        target_cwd: Optional[str] = None, intent: Optional[Mapping[str, Any]] = None,
        branch: Optional[str] = None, repo_root: Optional[str] = None,
        history: Any = None, owner: Any = None,
    ) -> dict[str, Any]:
        """Refused: no native thread can move the workspace of a reference row."""
        raise CapabilityUnsupported(CAPABILITY)

    def resume_completed_native_codex_compaction(
        self, *, epoch: int, target_session_id: str, thread_id: str,
        identity: Mapping[str, Any], snapshot: Mapping[str, Any],
    ) -> Optional[dict[str, Any]]:
        """Refused: the reference keeps no native compaction outcome to rebind."""
        raise CapabilityUnsupported(CAPABILITY)

    def begin_native_codex_compaction(self, *, epoch: int, target_session_id: str, thread_id: str,
                                     identity: Mapping[str, Any], snapshot: Mapping[str, Any]) -> dict[str, Any]:
        """Refused: the reference has no native call to fence."""
        raise CapabilityUnsupported(CAPABILITY)

    def complete_native_codex_compaction(self, *, epoch: int, token: Mapping[str, Any],
                                         outcome: Mapping[str, Any]) -> None:
        """Refused: no native compaction intent can exist here."""
        raise CapabilityUnsupported(CAPABILITY)

    def clear_unsubmitted_native_codex_compaction(self, *, epoch: int, token: Mapping[str, Any]) -> None:
        """Refused: no native compaction intent can exist here."""
        raise CapabilityUnsupported(CAPABILITY)

    def pending_native_codex_compaction(self, target_session_id: str) -> Optional[dict[str, Any]]:
        """Refused: no native compaction intent can exist here."""
        raise CapabilityUnsupported(CAPABILITY)

    def resolve_native_codex_compaction(self, *, epoch: int, target_session_id: str, thread_id: str,
                                        request_key: str, request_digest: str, verified_status: str) -> str:
        """Refused: no native compaction intent can exist here."""
        raise CapabilityUnsupported(CAPABILITY)
