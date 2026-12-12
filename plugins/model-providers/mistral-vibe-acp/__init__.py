"""Mistral Vibe 3.2.1 as an inference-only structured Hermes provider."""

from __future__ import annotations

from providers import register_provider

from .client import VibeACPClient
from .profile import DEFAULT_COMMAND, VibeACPProfile

__all__ = ["VibeACPClient", "VibeACPProfile"]


register_provider(
    VibeACPProfile(
        name="mistral-vibe-acp",
        aliases=("vibe-acp", "mistral-vibe"),
        display_name="Mistral Vibe (structured ACP)",
        description="Vibe 3.2.1 inference with Hermes-owned tools, approvals, and delegation",
        auth_type="external_process",
        api_mode="chat_completions",
        supports_streaming=True,
        supports_health_check=False,
        supports_vision=False,
        supports_vision_tool_messages=False,
        process_command=DEFAULT_COMMAND,
        process_command_env_vars=("VIBE_ACP_LOCAL_COMMAND",),
        fallback_models=(),
        base_url="process://mistral-vibe-structured",
    )
)
