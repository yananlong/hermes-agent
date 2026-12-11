"""Context windows for the structured Vibe ACP route's models (Mistral-hosted lineup).

Vibe 3.2.1's own model catalog (``VIBE_HOME/model_catalog_cache.json``) is the authority for
the ids the structured provider offers, and the route's provider key never appears in
models.dev, so resolution lands on ``DEFAULT_CONTEXT_LENGTHS``. These contracts pin that
landing so the route cannot silently fall back to the 256K default (mistral-large-4-0 did,
observed 2026-12-11) or over-meter a capped free tier (zai-glm-5-3-flash-vibe-free).
"""

from unittest.mock import patch

from agent.model_metadata import get_model_context_length

VIBE_ROUTE = {"provider": "mistral-vibe-acp", "base_url": "process://mistral-vibe-structured"}

# id -> window declared by Vibe 3.2.1's model catalog. deepseek-v4-1-flash-1017 is pinned to
# the family entry (1M, DeepSeek's own API docs) rather than the Mistral-hosted 1,048,576:
# the family key serves every provider and the direction is conservative (compacts early).
VIBE_CATALOG_WINDOWS = {
    "mistral-large-4-0": 1_048_576,
    "mistral-medium-latest": 262_144,
    "zai-glm-5-3": 1_048_576,
    "zai-glm-5-3-flash": 1_048_576,
    "zai-glm-5-3-flash-vibe-free": 262_144,
    "deepseek-v4-1-flash-1017": 1_000_000,
}


def _vibe_route_context(model: str) -> int:
    """Offline resolution for the structured Vibe route: no caches, no endpoints, no network."""
    with patch("agent.model_metadata.get_cached_context_length", return_value=None), \
         patch("agent.model_metadata._query_ollama_api_show", return_value=None), \
         patch("agent.model_metadata.fetch_endpoint_model_metadata", return_value={}), \
         patch("agent.model_metadata.fetch_model_metadata", return_value={}), \
         patch("agent.models_dev.fetch_models_dev", return_value={}):
        return get_model_context_length(model, **VIBE_ROUTE)


def test_vibe_catalog_ids_resolve_to_their_declared_windows():
    for model, window in VIBE_CATALOG_WINDOWS.items():
        assert _vibe_route_context(model) == window, model


def test_mistral_large_4_family_entry_covers_the_vibe_and_models_dev_ids():
    """The Vibe catalog spells the id ``mistral-large-4-0``; models.dev's Mistral provider
    spells it ``mistral-large-4``. One family entry must cover both at 1,048,576 — the
    observed bug was the 256K fallback with a warning on the delegation route's model."""
    assert _vibe_route_context("mistral-large-4") == 1_048_576
    assert _vibe_route_context("mistral-large-4-0") == 1_048_576


def test_capped_vibe_free_flash_tier_beats_the_family_key():
    """``glm-5.3-flash`` (1,048,576) is a substring of the vibe-free id; the longer capped
    key must win or the route would never compact inside the free tier's real 262,144."""
    from agent.model_metadata import _longest_key_match, DEFAULT_CONTEXT_LENGTHS

    hit = _longest_key_match(DEFAULT_CONTEXT_LENGTHS, "zai-glm-5-3-flash-vibe-free")
    assert hit == ("glm-5.3-flash-vibe-free", 262_144)
