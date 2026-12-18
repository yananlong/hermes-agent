"""Hermes provider profile for the Vibe 3 structured ACP transport."""

from __future__ import annotations

import logging
from pathlib import Path
from typing import Any

from providers.base import ProviderProfile

from .client import VibeACPClient

DEFAULT_COMMAND = str(Path(__file__).with_name("vibe-acp-local"))
GLM_5_4_MODEL = "zai-glm-5-4"
_LOG = logging.getLogger(__name__)


class VibeACPProfile(ProviderProfile):
    """Vibe's Unified Harness performs inference; Hermes retains all tool execution."""

    def __init__(self, **kwargs: Any) -> None:
        # Vibe 3.2.1's extension refuses any route that is not its Mistral backend, so every
        # alias this provider offers -- including ``deepseek-…`` and ``zai-…`` ids -- runs
        # through Mistral's API, which accepts only a nine-character alphanumeric tool-call id.
        # The transport reads that from the route instead of guessing from the model's name.
        kwargs.setdefault("requires_mistral_tool_ids", True)
        super().__init__(**kwargs)

    def create_client(self, **client_kwargs: Any) -> VibeACPClient:
        # The bundled launcher, rather than stock `vibe-acp`, installs the reviewed 3.2.1
        # structured-completion hook inside the Vibe Python process.
        command = client_kwargs.pop("acp_command", None)
        process_command = client_kwargs.pop("command", None)
        args = client_kwargs.pop("acp_args", None)
        process_args = client_kwargs.pop("args", None)
        return VibeACPClient(
            acp_command=command or process_command or DEFAULT_COMMAND,
            acp_args=args or process_args or (),
            **client_kwargs,
        )

    def build_api_kwargs_extras(
        self,
        *,
        reasoning_config: dict | None = None,
        **_context: Any,
    ) -> tuple[dict[str, Any], dict[str, Any]]:
        from agent.reasoning_effort import requested_effort

        effort = requested_effort(reasoning_config)
        if reasoning_config is not None and effort is None:
            return {}, {"reasoning_effort": "none"}
        return {}, ({"reasoning_effort": effort} if effort else {})

    def get_model_context_length(self, model: str) -> int | None:
        return 1_048_576 if model == GLM_5_4_MODEL else None

    def supported_reasoning_efforts(self, model: str | None) -> tuple[str, ...] | None:
        if model == GLM_5_4_MODEL:
            return ("low", "high", "max")
        return None

    def fetch_models(self, **_kwargs: Any) -> list[str] | None:
        """Read the exact model aliases Vibe offers over ACP; this does no inference."""
        try:
            models = VibeACPClient().list_models(timeout_seconds=30.0)
            if not models:
                return [GLM_5_4_MODEL]
            return list(dict.fromkeys([*models, GLM_5_4_MODEL]))
        except Exception:  # health: allow BLE001 -- a catalog probe failure returns None; the traceback is logged below
            _LOG.debug("Could not read the Vibe ACP model list", exc_info=True)
            return None
