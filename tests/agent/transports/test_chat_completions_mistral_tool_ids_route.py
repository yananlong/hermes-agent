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
    _mistral_tool_id,
    _route_requires_mistral_tool_ids,
)
from providers.base import ProviderProfile

MISTRAL_ID = re.compile(r"[A-Za-z0-9]{9}")
PROCESS_ROUTE = {"base_url": "process://structured-acp"}
FOREIGN_ALIAS = "deepseek-v4-1-flash-1017"
# A raw id whose digest is itself a legal Mistral id: another call may already hold it.
COLLIDING_LITERAL_ID = _mistral_tool_id("call_foo")
assert COLLIDING_LITERAL_ID == "Ke3wpZxZr" and COLLIDING_LITERAL_ID != "call_foo"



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


def _call(call_id: str, name: str):
    return {"id": call_id, "type": "function", "function": {"name": name, "arguments": "{}"}}


def _two_call_history(call_ids, result_ids):
    """One batch with two simultaneous calls, then one tool result per call."""
    return [
        {"role": "user", "content": "run both"},
        {"role": "assistant", "content": "", "tool_calls": [
            _call(call_ids[0], "delegate_task"),
            _call(call_ids[1], "terminal"),
        ]},
        {"role": "tool", "content": "delegated", "tool_call_id": result_ids[0]},
        {"role": "tool", "content": "done", "tool_call_id": result_ids[1]},
    ]


def _wire_pairs(history):
    kwargs = ChatCompletionsTransport().build_kwargs(
        FOREIGN_ALIAS, history, [_tool()], provider_profile=_profile(requires_mistral_tool_ids=True),
        provider_name="structured-acp", base_url="process://structured-acp",
    )
    call_ids = [tc["id"] for row in kwargs["messages"] if row.get("tool_calls")
                for tc in row["tool_calls"]]
    results = [row["tool_call_id"] for row in kwargs["messages"] if row["role"] == "tool"]
    return call_ids, results, kwargs["messages"]


def test_colliding_ids_in_one_batch_stay_distinct_and_each_result_pairs_with_its_own_call():
    """``call_foo`` hashes onto a legal id another call already carries; both must survive.

    A duplicated wire id makes the provider key two calls by one id, so it overwrites
    the first call's name and the first result is later executed as the second call.
    """
    history = _two_call_history(
        ("call_foo", COLLIDING_LITERAL_ID), ("call_foo", COLLIDING_LITERAL_ID),
    )
    call_ids, result_ids, _ = _wire_pairs(history)

    assert len(set(call_ids)) == 2, call_ids
    assert all(MISTRAL_ID.fullmatch(call_id) for call_id in call_ids)
    assert result_ids == call_ids
    # The wire copy is what moves; the stored history keeps its own ids.
    assert [tc["id"] for tc in history[1]["tool_calls"]] == ["call_foo", COLLIDING_LITERAL_ID]


def test_an_already_valid_id_keeps_its_identity_when_another_raw_id_hashes_onto_it():
    """Which call wins must not rewrite an id that was already legal: past results hold it."""
    history = _two_call_history(
        (COLLIDING_LITERAL_ID, "call_foo"), (COLLIDING_LITERAL_ID, "call_foo"),
    )
    call_ids, result_ids, _ = _wire_pairs(history)

    assert call_ids[0] == COLLIDING_LITERAL_ID
    assert call_ids[1] != COLLIDING_LITERAL_ID
    assert result_ids == call_ids


def test_collision_pairing_survives_the_next_turn_when_the_history_grows():
    """History is append-only: the first turn's ids must not move when later calls arrive."""
    first_turn = _two_call_history(
        ("call_foo", COLLIDING_LITERAL_ID), ("call_foo", COLLIDING_LITERAL_ID),
    )
    call_ids, _, _ = _wire_pairs(first_turn)

    next_turn = first_turn + [
        {"role": "assistant", "content": "", "tool_calls": [_call("call_bar", "read_file")]},
        {"role": "tool", "content": "data", "tool_call_id": "call_bar"},
        {"role": "user", "content": "now summarize"},
    ]
    next_call_ids, next_result_ids, _ = _wire_pairs(next_turn)

    assert next_call_ids[:2] == call_ids
    assert next_result_ids[:2] == call_ids
    assert next_result_ids[2] == next_call_ids[2]
    assert len(set(next_call_ids)) == 3


def test_an_orphaned_result_cannot_take_a_live_call_id():
    """A pruned call's result must not borrow a live call's id and be labelled as it."""
    history = [
        {"role": "user", "content": "x"},
        {"role": "assistant", "content": "", "tool_calls": [_call(COLLIDING_LITERAL_ID, "terminal")]},
        {"role": "tool", "content": "orphaned", "tool_call_id": "call_foo"},
        {"role": "tool", "content": "live", "tool_call_id": COLLIDING_LITERAL_ID},
    ]
    call_ids, result_ids, _ = _wire_pairs(history)

    assert call_ids == [COLLIDING_LITERAL_ID]
    assert result_ids[0] != COLLIDING_LITERAL_ID
    assert MISTRAL_ID.fullmatch(result_ids[0])
    assert result_ids[1] == COLLIDING_LITERAL_ID


def test_retry_repeats_the_same_collision_free_assignment():
    """A retried request must send the same ids: the cache prefix and the pairing depend on it."""
    history = _two_call_history(
        ("call_foo", COLLIDING_LITERAL_ID), ("call_foo", COLLIDING_LITERAL_ID),
    )
    first = _wire_pairs(history)[:2]
    second = _wire_pairs(history)[:2]

    assert first == second
    assert len(set(first[0])) == 2
