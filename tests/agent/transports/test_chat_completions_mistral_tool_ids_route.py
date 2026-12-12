"""A profile whose backend is Mistral's API keeps tool ids Mistral-shaped for every alias.

The transport's route heuristics (``_route_requires_mistral_tool_ids``) recognise a ``mistral.ai``
host or a Mistral-named model. A process route can run the Mistral backend for aliases that look
nothing like Mistral (a structured ACP provider offering ``deepseek-…`` / ``zai-…``), and Mistral
answers 400 "Unexpected tool call id" for a ``tool_call_id`` that is not nine alphanumeric
characters. The profile declares the backend, so the id rewrite follows the route instead of the
model's name.
"""

import json
import re
from typing import Any

from agent.transports.chat_completions import (
    ChatCompletionsTransport,
    _route_requires_mistral_tool_ids,
)
from providers.base import ProviderProfile

MISTRAL_ID = re.compile(r"[A-Za-z0-9]{9}")
PROCESS_ROUTE = {"base_url": "process://structured-acp"}
FOREIGN_ALIAS = "deepseek-v4-1-flash-1017"


def _profile(**overrides: Any):
    return ProviderProfile(name="structured-acp", auth_type="external_process", **PROCESS_ROUTE, **overrides)


def _history(call_id: str):
    return [
        {"role": "user", "content": "delegate this"},
        {
            "role": "assistant",
            "content": "Working on it.",
            "tool_calls": [
                {
                    "id": call_id,
                    "type": "function",
                    "function": {"name": "delegate_task", "arguments": json.dumps({"tasks": [{"goal": "g"}]})},
                }
            ],
        },
        {"role": "tool", "content": "accepted", "tool_call_id": call_id},
    ]


def _tool():
    return {
        "type": "function",
        "function": {
            "name": "delegate_task",
            "description": "Spawn subagents.",
            "parameters": {"type": "object", "properties": {"tasks": {"type": "array"}}},
        },
    }


def _wire_messages(profile, *, model: str = FOREIGN_ALIAS, call_id: str = "call_01HZX9ABC"):
    kwargs = ChatCompletionsTransport().build_kwargs(
        model, _history(call_id), [_tool()], provider_profile=profile, provider_name=profile.name,
        base_url=profile.base_url,
    )
    assistant = next(row for row in kwargs["messages"] if row.get("tool_calls"))
    result = next(row for row in kwargs["messages"] if row["role"] == "tool")
    return assistant["tool_calls"][0]["id"], result["tool_call_id"]


def test_profile_declaration_is_off_by_default():
    """Only a profile that names its backend gets the rewrite; nothing changes by accident."""
    assert _profile().requires_mistral_tool_ids is False


def test_declared_mistral_backend_maps_foreign_ids_and_keeps_the_pair_matched():
    call_id, result_id = _wire_messages(_profile(requires_mistral_tool_ids=True))
    assert MISTRAL_ID.fullmatch(call_id), call_id
    assert result_id == call_id


def test_declared_mistral_backend_keeps_a_composite_bridge_id_paired():
    """``call_x|fc_y`` is stored as one id and its result as the call half; both map to one id."""
    call_id, result_id = _wire_messages(_profile(requires_mistral_tool_ids=True), call_id="call_01HZ|fc_01HZ")
    assert MISTRAL_ID.fullmatch(call_id), call_id
    assert result_id == call_id


def test_route_without_the_declaration_leaves_the_id_alone():
    """The pinned behaviour for ordinary routes: a foreign alias is not rewritten."""
    call_id, result_id = _wire_messages(_profile())
    assert (call_id, result_id) == ("call_01HZX9ABC", "call_01HZX9ABC")


def test_declaration_reaches_the_route_predicate():
    assert _route_requires_mistral_tool_ids(
        "structured-acp", FOREIGN_ALIAS, "process://structured-acp",
        profile=_profile(requires_mistral_tool_ids=True),
    )
    assert not _route_requires_mistral_tool_ids(
        "structured-acp", FOREIGN_ALIAS, "process://structured-acp", profile=_profile(),
    )
