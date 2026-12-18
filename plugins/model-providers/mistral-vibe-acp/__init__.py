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
        # The wire carries images in user messages and in tool-result messages; the
        # vendor's RustImageContentBlock accepts base64 payloads in both, and the
        # Mistral adapter passes them to the API as image_url parts.
        supports_vision=True,
        supports_vision_tool_messages=True,
        # Per-model pixel capability, declared only where measured on the vendor: PROBE
        # proved deepseek-v4-1-flash-1017 (effort max) and mistral-large-4-0 read images;
        # zai-glm-5-3 rejects image content (`images_not_supported`, 3051) and zai-glm-5-4
        # could not be measured, so neither is declared here. Core's user-image routing
        # reads these entries, not the provider-wide flags.
        model_capabilities={
            "deepseek-v4-1-flash-1017": {"supports_vision": True},
            "mistral-large-4-0": {"supports_vision": True},
        },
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
