"""A linked Claude history keeps a real peer prompt and hides injected metadata.

A live Claude session records a prompt delivered over the peer socket as an ``isMeta`` user
row stamped ``origin.kind == "peer"`` (verified against a real 2.1.328 transcript). The meta
flag keeps Claude's injected wrapper out of its own model turn; it does not mean the user never
said it. Dropping every meta row lost the prompt on reopen while its answer survived, so the
transcript read back as an answer to nothing.
"""

from __future__ import annotations

import json

from hermes_cli import claude_linked_history

SID = "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d"


def _peer_prompt_record(text: str = "carry on please") -> dict:
    """The row shape a live Claude session writes for a peer-delivered prompt."""
    return {
        "type": "user", "sessionId": SID, "uuid": "peer-user-uuid", "parentUuid": "seed-uuid",
        "isMeta": True,
        "origin": {
            "kind": "peer", "from": "uds:/tmp/cc-socks-1000/4242.sock",
            "verifiedPeerPid": 4242, "msg_id": "9a4f6a5a-2f6b-4a0e-9a57-0d8f0c3f1a11",
        },
        "cwd": "/workspace", "timestamp": "2026-12-13T10:00:00.000Z",
        "message": {"role": "user",
                    "content": f"Another Claude session sent a message: {text}"},
    }


def _meta_record(text: str, *, uuid: str = "meta-uuid", **extra) -> dict:
    """Another ``isMeta`` user row: injected context that must NOT become a chat row."""
    return {
        "type": "user", "sessionId": SID, "uuid": uuid, "parentUuid": "seed-uuid",
        "isMeta": True, "cwd": "/workspace", **extra,
        "message": {"role": "user", "content": text},
    }


def _answer_record(text: str = "peer answer") -> dict:
    return {
        "type": "assistant", "sessionId": SID, "uuid": "answer-uuid", "parentUuid": "peer-user-uuid",
        "cwd": "/workspace", "timestamp": "2026-12-13T10:00:05.000Z",
        "message": {"role": "assistant", "model": "claude-sonnet-4-5",
                    "stop_reason": "end_turn",
                    "content": [{"type": "text", "text": text}]},
    }


def _write(path, rows: list[dict]):
    path.write_text("".join(json.dumps(row) + "\n" for row in rows), encoding="utf-8")
    return path


def test_a_peer_inbound_prompt_survives_a_reopen_and_other_meta_rows_stay_hidden(tmp_path):
    path = _write(tmp_path / f"{SID}.jsonl", [
        _meta_record("a system-injected note the user never typed", uuid="injected"),
        _peer_prompt_record(),
        _answer_record(),
    ])

    rows = claude_linked_history.display_claude_messages(path)

    assert [row["role"] for row in rows] == ["user", "assistant"]
    assert rows[0]["content"] == "Another Claude session sent a message: carry on please"
    assert rows[1]["content"] == "peer answer"
    # The unrelated metadata row is still not part of the conversation.
    assert all("system-injected note" not in (row.get("content") or "") for row in rows)


def test_the_backwards_page_used_on_reopen_keeps_the_peer_prompt(tmp_path):
    path = _write(tmp_path / f"{SID}.jsonl", [
        _meta_record("a system-injected note the user never typed", uuid="injected"),
        _peer_prompt_record(),
        _answer_record(),
    ])

    rows, cursor = claude_linked_history.display_claude_messages_page(path, limit=50)

    assert cursor is None
    assert [row["role"] for row in rows] == ["user", "assistant"]
    assert rows[0]["content"] == "Another Claude session sent a message: carry on please"
