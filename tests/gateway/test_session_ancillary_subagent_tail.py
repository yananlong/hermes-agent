"""Canonical subagent-tail RPC respects the owning session's reasoning display gate."""

import threading
from types import SimpleNamespace

import pytest


@pytest.mark.asyncio
async def test_canonical_tail_hides_think_rows_and_partial_reasoning_prefix(tmp_path, monkeypatch):
    from agent.subagents.live_log import LiveTranscriptWriter
    from gateway import session_ancillary

    live = SimpleNamespace(
        event_stream=SimpleNamespace(lock=threading.Lock()), source=None, show_reasoning=False,
    )
    authority = SimpleNamespace(profile_id="profile-a", runner=SimpleNamespace(), sessions={"owner": live})
    connection = SimpleNamespace(authority=authority)
    ref = SimpleNamespace(session_id="owner", profile_id="profile-a")
    writer = LiveTranscriptWriter("deleg-canonical-tail", 0, "owned task", root=tmp_path)
    child = SimpleNamespace(_live_transcript_path=str(writer.path))
    records = [{"subagent_id": "child", "agent": child}]
    monkeypatch.setattr(session_ancillary, "authorize", lambda *_a, **_k: None)
    monkeypatch.setattr(session_ancillary, "physical_target", lambda *_a: object())
    monkeypatch.setattr(session_ancillary, "_require_current_route", lambda *_a, **_k: None)
    monkeypatch.setattr(session_ancillary, "_owner_objects", lambda *_a, **_k: (None, records))
    monkeypatch.setattr(session_ancillary, "_TAIL_BYTES", 128)
    tail_rpc = session_ancillary.handlers(connection)["subagent.tail"]

    writer.thinking("partial-canonical-think-row-" * 24)
    writer.tool_result("read_file", "visible canonical result")
    hidden = await tail_rpc(ref, {"session_id": "owner", "subagent_id": "child"})
    assert hidden["available"] and hidden["truncated"]
    assert "partial-canonical-think-row" not in hidden["text"]
    assert "visible canonical result" in hidden["text"]

    live.show_reasoning = True
    writer.thinking("visible canonical thought")
    shown = await tail_rpc(ref, {"session_id": "owner", "subagent_id": "child"})
    assert "think    | visible canonical thought" in shown["text"]
