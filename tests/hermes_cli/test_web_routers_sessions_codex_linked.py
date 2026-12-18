"""REST history routes for a linked Codex pointer stay on its native transcript."""

from contextlib import contextmanager
import sys
from types import SimpleNamespace

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from persistence_assembly import open_persistence, profile_scope
from tests.fixtures.storage_seed import seed_messages, seed_session


@pytest.fixture
def linked_sessions_api(tmp_path, monkeypatch):
    home = tmp_path / ".hermes"
    home.mkdir()
    monkeypatch.setenv("HERMES_HOME", str(home))
    store = open_persistence(profile_scope(home=home))
    seed_session(store, "logical-session", "desktop", profile_name="default")
    seed_session(store, "physical-session", "desktop", profile_name="default",
                 model_config={"codex_linked_thread": True, "codex_thread_id": "native-thread"})
    seed_messages(store, "physical-session", {"role": "assistant", "content": "stale local mirror"})
    seed_session(store, "normal-session", "desktop", profile_name="default")
    seed_messages(store, "normal-session",
                  {"role": "user", "content": "old local row", "timestamp": 1},
                  {"role": "assistant", "content": "new local row", "timestamp": 2})
    seed_session(store, "logical-foreign-owner", "desktop", profile_name="default")
    seed_session(store, "physical-foreign-owner", "desktop", profile_name="other",
                 model_config={"codex_linked_thread": True, "codex_thread_id": "other-thread"})
    seed_session(store, "logical-other", "desktop", profile_name="default")
    seed_session(store, "physical-other", "desktop", profile_name="default",
                 model_config={"codex_linked_thread": True, "codex_thread_id": "native-thread"})

    from hermes_cli.web_routers import sessions

    original_history_session_id = sessions._history_session_id

    def history_session_id(db, session_id, owner):
        physical = {
            "logical-session": "physical-session",
            "logical-foreign-owner": "physical-foreign-owner",
            "logical-other": "physical-other",
        }
        if session_id in physical:
            return session_id, physical[session_id]
        return original_history_session_id(db, session_id, owner)

    monkeypatch.setattr(sessions, "_history_session_id", history_session_id)

    def linked_thread_id(db, read_sid):
        row = db.sessions.get(read_sid)
        config = row.model_config if row is not None else {}
        if isinstance(config, dict) and config.get("codex_linked_thread") is True:
            return config.get("codex_thread_id")
        return None

    monkeypatch.setattr(sessions, "_codex_linked_thread_id", linked_thread_id)
    monkeypatch.setattr(sessions, "_with_db", lambda profile, fn, *, read_only: fn(store))
    monkeypatch.setattr(sessions, "_history_profile_home", lambda profile: home)
    monkeypatch.setattr(sessions, "_serving_profile", lambda profile: profile or "default")

    async def direct_transcript_pool(fn, *args, **kwargs):
        return fn(*args, **kwargs)

    monkeypatch.setattr(sessions, "_on_transcript_pool", direct_transcript_pool)

    @contextmanager
    def profile_runtime_scope(scope):
        assert scope["profile_home"] == home
        yield

    from tui_gateway import server

    monkeypatch.setattr(server, "_session_profile_runtime_scope", profile_runtime_scope)

    app = FastAPI()
    app.include_router(sessions.manage_router)
    with TestClient(app) as client:
        yield store, client, home, sessions
    store.close()


def _native_rows():
    return [{"id": f"native-row-{index}", "role": "user", "content": f"safe row {index}"}
            for index in range(6)]


def test_linked_messages_use_physical_pointer_but_return_logical_id_and_cursor_pages(
    linked_sessions_api, monkeypatch,
):
    store, client, home, _sessions = linked_sessions_api
    rows = _native_rows()
    calls = []

    def read_window(thread_id, *, session_id, model, profile_home, limit, offset,
                    latest, session_db, platform, before_row_id=None):
        assert thread_id == "native-thread"
        assert session_id == "physical-session"
        assert profile_home == home and session_db is store and platform == "desktop"
        calls.append((limit, offset, latest, before_row_id))
        if not latest:
            return rows[offset:offset + limit]
        if before_row_id is None:
            end = len(rows) - offset
            start = max(0, end - limit)
            return rows[start:end]
        index = next(i for i, row in enumerate(rows) if row["id"] == before_row_id)
        return rows[:index][-limit:]

    monkeypatch.setitem(
        sys.modules,
        "gateway.session_linked_codex",
        SimpleNamespace(read_display_history_window=read_window),
    )

    def stale_read(*args, **kwargs):
        raise AssertionError("linked messages must not read the SQLite mirror")

    monkeypatch.setattr(store.messages, "read_transcript_page", stale_read)

    first = client.get("/api/sessions/logical-session/messages",
                       params={"profile": "default", "limit": 2, "order": "latest"})
    assert first.status_code == 200, first.text
    first_page = first.json()
    assert first_page["session_id"] == "logical-session"
    assert [row["content"] for row in first_page["messages"]] == ["safe row 4", "safe row 5"]
    assert first_page["pagination"]["has_more"] is True
    cursor = first_page["pagination"]["next_cursor"]
    assert isinstance(cursor, str) and cursor
    assert calls == [(3, 0, True, None)]

    second = client.get("/api/sessions/logical-session/messages", params={
        "profile": "default", "limit": 2, "order": "latest", "before_cursor": cursor,
    })
    assert second.status_code == 200, second.text
    second_page = second.json()
    assert second_page["session_id"] == "logical-session"
    assert [row["content"] for row in second_page["messages"]] == ["safe row 2", "safe row 3"]
    assert second_page["pagination"]["has_more"] is True
    # The cursor carries the OLDEST row of the first page by its real identity, not an offset.
    assert calls[-1] == (3, 0, True, "native-row-4")

    third = client.get("/api/sessions/logical-session/messages", params={
        "profile": "default", "limit": 2, "order": "latest",
        "before_cursor": second_page["pagination"]["next_cursor"],
    })
    assert third.status_code == 200, third.text
    assert [row["content"] for row in third.json()["messages"]] == ["safe row 0", "safe row 1"]
    assert third.json()["pagination"]["has_more"] is False
    assert third.json()["pagination"]["next_cursor"] is None
    assert calls[-2:] == [(3, 0, True, "native-row-2"), (1, 0, True, "native-row-0")]


def test_linked_cursor_probe_reports_more_when_native_byte_budget_shortens_page(
    linked_sessions_api, monkeypatch,
):
    _, client, _, _ = linked_sessions_api
    calls = []

    def byte_bounded_window(thread_id, *, limit, offset, latest, **kwargs):
        calls.append((limit, offset, latest))
        if limit > 1:
            return [{"id": "newest", "role": "user", "content": "safe newest"}]
        return [] if offset > 1 else [{"id": "older", "role": "user", "content": "safe older"}]

    monkeypatch.setitem(
        sys.modules,
        "gateway.session_linked_codex",
        SimpleNamespace(read_display_history_window=byte_bounded_window),
    )
    response = client.get("/api/sessions/logical-session/messages",
                          params={"profile": "default", "limit": 2, "order": "latest"})
    assert response.status_code == 200, response.text
    page = response.json()
    assert [row["content"] for row in page["messages"]] == ["safe newest"]
    assert page["pagination"]["has_more"] is True
    assert page["pagination"]["next_cursor"]
    assert calls == [(3, 0, True), (1, 1, True)]


def test_linked_before_cursor_is_bound_to_owner_and_thread(linked_sessions_api, monkeypatch):
    _, client, _, sessions = linked_sessions_api
    native = SimpleNamespace(read_display_history_window=lambda *args, **kwargs: _native_rows()[-3:])
    monkeypatch.setitem(sys.modules, "gateway.session_linked_codex", native)
    first = client.get("/api/sessions/logical-session/messages",
                       params={"profile": "default", "limit": 2, "order": "latest"}).json()
    cursor = first["pagination"]["next_cursor"]

    monkeypatch.setattr(sessions, "_codex_linked_thread_id", lambda store, sid: "changed-thread")
    stale_thread = client.get("/api/sessions/logical-session/messages", params={
        "profile": "default", "limit": 2, "order": "latest", "before_cursor": cursor,
    })
    assert stale_thread.status_code == 400
    assert "before_cursor" in stale_thread.json()["detail"]


def test_linked_before_cursor_is_bound_to_physical_session(linked_sessions_api, monkeypatch):
    _, client, _, _ = linked_sessions_api
    monkeypatch.setitem(
        sys.modules,
        "gateway.session_linked_codex",
        SimpleNamespace(read_display_history_window=lambda *args, **kwargs: _native_rows()[-3:]),
    )
    first = client.get("/api/sessions/logical-session/messages",
                       params={"profile": "default", "limit": 2, "order": "latest"}).json()
    response = client.get("/api/sessions/logical-other/messages", params={
        "profile": "default", "limit": 2, "order": "latest",
        "before_cursor": first["pagination"]["next_cursor"],
    })
    assert response.status_code == 400
    assert "before_cursor" in response.json()["detail"]


def test_linked_before_cursor_rejects_malformed_tokens(linked_sessions_api):
    _, client, _, _ = linked_sessions_api
    response = client.get("/api/sessions/logical-session/messages", params={
        "profile": "default", "limit": 2, "order": "latest", "before_cursor": "lc2.%%%",
    })
    assert response.status_code == 400
    assert "invalid linked before_cursor" in response.json()["detail"]


def test_linked_pointer_lookup_refuses_a_foreign_physical_owner(linked_sessions_api, monkeypatch):
    _, client, _, _ = linked_sessions_api
    lookup_calls = []

    def linked_thread_id(store, read_sid):
        lookup_calls.append(read_sid)
        return "other-thread"

    from hermes_cli.web_routers import sessions

    monkeypatch.setattr(sessions, "_codex_linked_thread_id", linked_thread_id)
    response = client.get("/api/sessions/logical-foreign-owner/messages",
                          params={"profile": "default", "limit": 2, "order": "latest"})
    assert response.status_code == 404
    assert lookup_calls == []


def test_single_message_endpoint_never_returns_a_linked_sqlite_mirror(linked_sessions_api, monkeypatch):
    store, client, _, _ = linked_sessions_api

    def stale_read(*args, **kwargs):
        raise AssertionError("single-message reads must not expose a stale SQLite mirror")

    monkeypatch.setattr(store.messages, "read_display_message", stale_read)
    response = client.get("/api/sessions/logical-session/messages/1", params={"profile": "default"})
    assert response.status_code == 409
    assert "linked Codex" in response.json()["detail"]


def test_normal_session_messages_keep_v1_page_and_before_cursor_contract(linked_sessions_api):
    _, client, _, _ = linked_sessions_api
    newest = client.get("/api/sessions/normal-session/messages",
                        params={"profile": "default", "limit": 1, "order": "latest"})
    assert newest.status_code == 200, newest.text
    page = newest.json()
    assert page["session_id"] == "normal-session"
    assert [row["content"] for row in page["messages"]] == ["new local row"]
    assert page["pagination"]["has_more"] is True
    assert not page["pagination"]["next_cursor"].startswith("lc2.")
    older = client.get("/api/sessions/normal-session/messages", params={
        "profile": "default", "limit": 1, "order": "latest",
        "before_cursor": page["pagination"]["next_cursor"],
    })
    assert older.status_code == 200, older.text
    assert [row["content"] for row in older.json()["messages"]] == ["old local row"]
    assert older.json()["pagination"]["has_more"] is False
    assert older.json()["pagination"]["next_cursor"] is None


def test_linked_full_walk_stays_inside_its_physical_owner_without_skips_or_repeats(
    linked_sessions_api, monkeypatch,
):
    """Page every linked session end to end: one native thread per physical owner, no bleed."""
    store, client, home, _sessions = linked_sessions_api
    seed_session(store, "physical-second", "desktop", profile_name="default",
                 model_config={"codex_linked_thread": True, "codex_thread_id": "second-thread"})
    threads = {
        "native-thread": [{"id": f"a-{i}", "role": "user", "content": f"a row {i}"} for i in range(6)],
        "second-thread": [{"id": f"b-{i}", "role": "user", "content": f"b row {i}"} for i in range(4)],
    }
    reads = []

    def read_window(thread_id, *, session_id, model, profile_home, limit, offset,
                    latest, session_db, platform, before_row_id=None):
        assert thread_id in threads
        assert profile_home == home and session_db is store and platform == "desktop"
        reads.append((thread_id, session_id))
        rows = threads[thread_id]
        if not latest:
            return rows[offset:offset + limit]
        if before_row_id is None:
            end = len(rows) - offset
            return rows[max(0, end - limit):end]
        index = next(i for i, row in enumerate(rows) if row["id"] == before_row_id)
        return rows[:index][-limit:]

    monkeypatch.setitem(
        sys.modules,
        "gateway.session_linked_codex",
        SimpleNamespace(read_display_history_window=read_window),
    )

    def walk(session_id):
        seen, cursor, pages = [], None, 0
        while True:
            params = {"profile": "default", "limit": 1, "order": "latest"}
            if cursor is not None:
                params["before_cursor"] = cursor
            response = client.get(f"/api/sessions/{session_id}/messages", params=params)
            assert response.status_code == 200, response.text
            page = response.json()
            pages += 1
            seen = [row["content"] for row in page["messages"]] + seen
            if not page["pagination"]["has_more"]:
                assert page["pagination"]["next_cursor"] is None
                break
            assert page["pagination"]["next_cursor"], page["pagination"]
            cursor = page["pagination"]["next_cursor"]
        assert pages == len(threads_per_session[session_id])
        return seen

    threads_per_session = {"logical-session": threads["native-thread"],
                           "physical-second": threads["second-thread"]}
    assert walk("logical-session") == [f"a row {i}" for i in range(6)]
    assert walk("physical-second") == [f"b row {i}" for i in range(4)]
    assert set(reads) == {("native-thread", "physical-session"),
                          ("second-thread", "physical-second")}


def test_linked_history_never_crosses_a_profile_or_owner_boundary(linked_sessions_api, monkeypatch):
    _, client, _, _ = linked_sessions_api
    reads = []

    def read_window(thread_id, **kwargs):
        reads.append((thread_id, kwargs.get("session_id")))
        return _native_rows()[-3:]

    monkeypatch.setitem(
        sys.modules,
        "gateway.session_linked_codex",
        SimpleNamespace(read_display_history_window=read_window),
    )

    foreign_profile = client.get("/api/sessions/physical-foreign-owner/messages",
                                 params={"profile": "default", "limit": 2, "order": "latest"})
    assert foreign_profile.status_code == 404
    assert reads == []

    first = client.get("/api/sessions/logical-session/messages",
                       params={"profile": "default", "limit": 2, "order": "latest"})
    assert first.status_code == 200, first.text
    cursor = first.json()["pagination"]["next_cursor"]
    assert isinstance(cursor, str) and cursor
    reads.clear()

    crossed = client.get("/api/sessions/logical-session/messages", params={
        "profile": "other", "limit": 2, "order": "latest", "before_cursor": cursor,
    })
    assert crossed.status_code == 404
    assert reads == []


def test_linked_cursor_pages_stably_while_the_native_thread_grows(
    linked_sessions_api, monkeypatch,
):
    """Turns appended between two page reads must not shift the window and repeat rows."""
    store, client, home, _sessions = linked_sessions_api
    rows = _native_rows()
    for index, row in enumerate(rows):
        row["codex_native_row_id"] = f"codex:{index}"
    anchors = []

    def read_window(thread_id, *, session_id, model, profile_home, limit, offset,
                    latest, session_db, platform, before_row_id=None):
        assert profile_home == home and session_db is store and platform == "desktop"
        anchors.append(before_row_id)
        if before_row_id is None:
            end = len(rows) - offset
            return rows[max(0, end - limit):end]
        index = next(i for i, row in enumerate(rows)
                     if row["codex_native_row_id"] == before_row_id)
        return rows[:index][-limit:]

    monkeypatch.setitem(
        sys.modules,
        "gateway.session_linked_codex",
        SimpleNamespace(read_display_history_window=read_window),
    )

    first = client.get("/api/sessions/logical-session/messages",
                       params={"profile": "default", "limit": 2, "order": "latest"})
    assert first.status_code == 200, first.text
    first_page = first.json()
    assert [row["content"] for row in first_page["messages"]] == ["safe row 4", "safe row 5"]
    # A new native turn lands after the first page was read.
    rows.append({"id": "native-row-6", "codex_native_row_id": "codex:6",
                 "role": "user", "content": "safe row 6"})

    seen = [row["content"] for row in first_page["messages"]]
    cursor = first_page["pagination"]["next_cursor"]
    pages = 0
    while cursor:
        pages += 1
        assert pages < 10
        page = client.get("/api/sessions/logical-session/messages", params={
            "profile": "default", "limit": 2, "order": "latest", "before_cursor": cursor,
        })
        assert page.status_code == 200, page.text
        body = page.json()
        seen = [row["content"] for row in body["messages"]] + seen
        cursor = body["pagination"]["next_cursor"]
    # The appended turn is newer than the held anchor, so it is not replayed as older history,
    # and no row is returned twice.
    assert seen == [f"safe row {index}" for index in range(6)]
    assert anchors[1] == "codex:4"


def test_linked_history_refuses_a_cursor_whose_anchor_vanished(linked_sessions_api, monkeypatch):
    from persistence.core.errors import AuthorityRefusal

    _, client, _, _ = linked_sessions_api
    rows = _native_rows()
    for index, row in enumerate(rows):
        row["codex_native_row_id"] = f"codex:{index}"

    def read_window(thread_id, *, limit, offset, latest, **kwargs):
        if kwargs.get("before_row_id") is not None:
            raise AuthorityRefusal("invalid_params", field="before_row_id",
                                   detail="linked history cursor is gone")
        return rows[-limit:]

    monkeypatch.setitem(
        sys.modules,
        "gateway.session_linked_codex",
        SimpleNamespace(read_display_history_window=read_window),
    )
    first = client.get("/api/sessions/logical-session/messages",
                       params={"profile": "default", "limit": 1, "order": "latest"})
    assert first.status_code == 200, first.text
    cursor = first.json()["pagination"]["next_cursor"]
    assert isinstance(cursor, str) and cursor

    stale = client.get("/api/sessions/logical-session/messages", params={
        "profile": "default", "limit": 1, "order": "latest", "before_cursor": cursor,
    })
    assert stale.status_code == 409
    assert "before_cursor" in stale.json()["detail"]


def _native_turn(index: int) -> dict:
    return {"id": f"turn-{index}", "status": "completed", "items": [
        {"type": "userMessage", "id": f"u-{index}",
         "content": [{"type": "text", "text": f"q{index}"}]},
        {"type": "agentMessage", "id": f"a-{index}", "text": f"a{index}"},
    ]}


def test_route_issued_cursor_is_accepted_by_the_real_gateway(linked_sessions_api, monkeypatch):
    """The lc2 token the web route issues is the row anchor the real gateway seeks.

    This is the cross-lane contract: the desktop/web client only carries ``next_cursor``
    opaquely, the route encodes a row identity, and ``read_display_history_window`` decodes
    that identity against the native thread. Bypassing the route's fake gateway module is
    deliberate — a mock that accepts any string cannot prove the two halves agree.
    """
    import hermes_cli.codex_linked_threads as clt

    _, client, home, _sessions = linked_sessions_api
    turns = [_native_turn(index) for index in range(1, 6)]

    def read_codex_history(thread_id, cursor=None, limit=50, sort_direction="asc", client=None):
        assert thread_id == "native-thread"
        ordered = list(turns)
        if sort_direction == "desc":
            ordered.reverse()
        start = int(cursor) if cursor else 0
        next_start = start + limit
        return {"turns": ordered[start:next_start],
                "next_cursor": str(next_start) if next_start < len(ordered) else None}

    @contextmanager
    def codex_client(*, profile_home=None):
        assert profile_home == home
        yield object()

    monkeypatch.setattr(clt, "read_codex_history", read_codex_history)
    monkeypatch.setattr(clt, "_codex_client", codex_client)

    first = client.get("/api/sessions/logical-session/messages",
                       params={"profile": "default", "limit": 2, "order": "latest"})
    assert first.status_code == 200, first.text
    first_page = first.json()
    assert [row["content"] for row in first_page["messages"]] == ["q5", "a5"]
    assert first_page["pagination"]["has_more"] is True
    cursor = first_page["pagination"]["next_cursor"]
    assert isinstance(cursor, str) and cursor.startswith("lc2.")

    second = client.get("/api/sessions/logical-session/messages", params={
        "profile": "default", "limit": 2, "order": "latest", "before_cursor": cursor,
    })
    assert second.status_code == 200, second.text
    assert [row["content"] for row in second.json()["messages"]] == ["q4", "a4"]

    third = client.get("/api/sessions/logical-session/messages", params={
        "profile": "default", "limit": 2, "order": "latest",
        "before_cursor": second.json()["pagination"]["next_cursor"],
    })
    assert third.status_code == 200, third.text
    assert [row["content"] for row in third.json()["messages"]] == ["q3", "a3"]

    fourth = client.get("/api/sessions/logical-session/messages", params={
        "profile": "default", "limit": 2, "order": "latest",
        "before_cursor": third.json()["pagination"]["next_cursor"],
    })
    assert fourth.status_code == 200, fourth.text
    assert [row["content"] for row in fourth.json()["messages"]] == ["q2", "a2"]


def test_route_refuses_a_legacy_lc1_cursor_with_a_clear_error(linked_sessions_api):
    """An older-format (offset) linked cursor is refused by name, never reinterpreted."""
    import base64
    import hashlib
    import json

    from persistence.conversation.messages import TranscriptView

    _, client, _, _sessions = linked_sessions_api
    payload = ["lc1", 2,
               hashlib.sha256(b"physical-session").hexdigest(),
               hashlib.sha256(b"native-thread").hexdigest(),
               TranscriptView.ACTIVE.value]
    legacy = "lc1." + base64.urlsafe_b64encode(
        json.dumps(payload, separators=(",", ":")).encode()).decode().rstrip("=")
    response = client.get("/api/sessions/logical-session/messages", params={
        "profile": "default", "limit": 2, "order": "latest", "before_cursor": legacy,
    })
    assert response.status_code == 400
    detail = response.json()["detail"]
    assert "before_cursor" in detail and "older" in detail


