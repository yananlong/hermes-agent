"""Mistral Vibe 3.2.1 as an inference-only structured Hermes provider."""

from __future__ import annotations

from providers import register_provider

from .client import VibeACPClient
from .profile import DEFAULT_COMMAND, VibeACPProfile

__all__ = ["VibeACPClient", "VibeACPProfile"]


register_provider(
    VibeACPProfile(
        name="mistral-vibe-acp",
        aliases=("vibe-acp", "mistral-vibe", "mistral-vibe-api-acp", "vibe-api-acp"),
        display_name="Mistral Vibe (structured ACP)",
        description="Vibe 3.2.1 structured inference with Hermes-owned tools; GLM 5.4 uses the configured Mistral API credential",
        auth_type="external_process",
        api_mode="chat_completions",
        supports_streaming=True,
        supports_health_check=False,
        supports_vision=False,
        supports_vision_tool_messages=False,
        process_command=DEFAULT_COMMAND,
        process_command_env_vars=("VIBE_ACP_LOCAL_COMMAND",),
        # Preserve the live/cached subscription catalog, including entries a later
        # ACP catalog response may omit, and curate the API-scoped model into the
        # same provider row.
        fallback_models=(
            "mistral-large-4-0",
            "mistral-medium-latest",
            "zai-glm-5-3",
            "zai-glm-5-3-flash",
            "zai-glm-5-3-flash-vibe-free",
            "deepseek-v4-1-flash-1017",
            "zai-glm-5-4",
        ),
        base_url="process://mistral-vibe-structured",
    )
)
