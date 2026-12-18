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
        # Per-model pixel capability, declared only where measured on the vendor: measured
        # to read pixels -- deepseek-v4-1-flash-1017 (effort max), mistral-large-4-0,
        # zai-glm-5-4 (effort max, on the API-credential route), mistral-5-0-flash and
        # mistral-5-0-nano; zai-glm-5-3 rejects image content (`images_not_supported`, 3051).
        # The remaining offered models are unmeasured and stay undeclared. Core's
        # user-image routing reads these entries, not the provider-wide flags.
        model_capabilities={
            "deepseek-v4-1-flash-1017": {"supports_vision": True},
            "mistral-large-4-0": {"supports_vision": True},
            "zai-glm-5-4": {"supports_vision": True},
            "mistral-5-0-flash": {"supports_vision": True},
            "mistral-5-0-nano": {"supports_vision": True},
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
