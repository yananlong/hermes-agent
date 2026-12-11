"""Abort-path restoration helpers for context compression.

These are the pieces every abort/refusal path in ``agent.conversation_compression`` needs without
running the compressor: the prompt it must hand back untouched, and the pre-pass message snapshot
it must put back when the live list drifted.
"""

from __future__ import annotations

import copy
from typing import Any, Optional


def _existing_system_prompt(agent: Any, system_message: str) -> str:
    """Cached system prompt, or a fresh build when nothing is cached (abort paths)."""
    return getattr(agent, "_cached_system_prompt", None) or agent._build_system_prompt(system_message)


def _restore_messages_snapshot(messages: list, snapshot: Optional[list]) -> None:
    """Put the pre-compression deep snapshot back into the live list if it drifted."""
    if snapshot is not None and messages != snapshot:
        messages[:] = copy.deepcopy(snapshot)
