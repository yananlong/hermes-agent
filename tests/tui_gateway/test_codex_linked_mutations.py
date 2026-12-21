"""Editing a local projection must not alter a linked Codex conversation."""

from contextlib import contextmanager
import threading
from types import SimpleNamespace

import pytest

from persistence_assembly import open_persistence, profile_scope
from tests.fixtures.storage_read import transcript_rows
from tests.fixtures.storage_seed import seed_messages, seed_session
from tui_gateway import server


@pytest.mark.parametrize("truncation", [
    {},
    {"truncate_before_user_ordinal": 0},
    {"truncate_before_user_ordinal": 0, "confirm_truncate": True},
])
def test_linked_submit_truncation_is_rejected_before_any_write(truncation, tmp_path, monkeypatch):
    """A pointer row refuses a rewind whatever consent shape the request carries.

    The linked refusal outranks the truncation-consent gate: telling the client to retry with
    ``confirm_truncate=true`` would suggest a cut the row can never allow. Every shape must
    answer the linked refusal and leave both the live history and the durable row untouched.
    """
    db = open_persistence(profile_scope(home=tmp_path))
    seed_session(db, "linked", "desktop", model_config={
        "codex_linked_thread": True, "codex_thread_id": "01a1c4a4-7a29-7011-8493-04445af16d6e"})
    seed_messages(db, "linked", {"role": "user", "content": "keep"})

    @contextmanager
    def owner_db(_session):
        yield db

    monkeypatch.setattr(server, "_session_db", owner_db)
    session = {"session_key": "linked", "history": [{"role": "user", "content": "keep"}],
               "history_lock": threading.Lock()}
    try:
        error, fields = server._truncate_history_for_submit("request", "sid", session, truncation, None)
        assert "error" in error
        assert "linked Codex" in error["error"]["message"]
        assert fields == {}
        assert transcript_rows(db, "linked")[0]["content"] == "keep"
        assert session["history"][0]["content"] == "keep"
    finally:
        db.close()


def test_linked_runtime_and_workspace_controls_are_not_misleading(tmp_path, monkeypatch):
    db = open_persistence(profile_scope(home=tmp_path))
    seed_session(db, "linked", "desktop", cwd=str(tmp_path), model_config={
        "codex_linked_thread": True, "codex_thread_id": "01a1c4a4-7a29-7011-8493-04445af16d6e"})

    @contextmanager
    def owner_db(_session):
        yield db

    monkeypatch.setattr(server, "_session_db", owner_db)

    # Pin the native half: with a Codex CLI installed on the host this test runs on, a real
    # ``turn``-style resume would genuinely succeed and the workspace WOULD move (which is the
    # supported behaviour, not what this test is about). The property here is that a workspace
    # control whose native change cannot be applied does not silently rewrite the Hermes row.
    from tui_gateway.session_workdir import LinkedCodexWorkspaceError

    @contextmanager
    def no_native(*_args, **_kwargs):
        raise LinkedCodexWorkspaceError("native resume unavailable in this test")
        yield  # pragma: no cover

    monkeypatch.setattr(server, "_linked_codex_resume", no_native)
    session = {"session_key": "linked", "running": True, "history": [], "history_lock": threading.Lock()}
    server._sessions["linked-live"] = session
    try:
        for key, value in (("model", "gpt-6-luna"), ("reasoning", "high"), ("fast", "fast")):
            response = server.handle_request({"id": "set", "method": "config.set", "params": {
                "session_id": "linked-live", "key": key, "value": value}})
            assert "error" in response, (key, response)
        session["running"] = False
        response = server.handle_request({"id": "cwd", "method": "session.cwd.set", "params": {
            "session_id": "linked-live", "cwd": "/home"}})
        assert "error" in response
        assert db.sessions.get("linked").cwd == str(tmp_path)
        assert "pending_model_switch" not in session
    finally:
        server._sessions.pop("linked-live", None)
        db.close()


@pytest.mark.parametrize("kind", ["codex"])
def test_linked_codex_compression_runs_even_when_local_mirror_is_empty(kind, monkeypatch):
    """A linked CODEX row compacts natively through Hermes, whatever its local mirror holds."""
    import agent.conversation_compression_manual as manual

    called = []
    monkeypatch.setattr(server, "_session_linked_foreign_agent", lambda _session: kind)
    monkeypatch.setattr(server, "_set_session_context", lambda *a, **k: None)
    monkeypatch.setattr(server, "_clear_session_context", lambda *_: None)
    monkeypatch.setattr(server, "_get_usage", lambda *_: {})
    monkeypatch.setattr(manual, "compress_now", lambda _agent, history, *_args, **_kwargs: (
        called.append(list(history)) or SimpleNamespace(status="compressed", after_messages=[], removed=0)))
    session = {"session_key": "linked", "cwd": "/home", "history": [], "history_version": 0,
               "history_lock": threading.Lock(), "agent": object()}
    server._compress_session_history(session)
    assert called == [[]]


@pytest.mark.parametrize("kind, label", [("claude", "Claude Code"), ("mistral", "Mistral Vibe")])
def test_linked_claude_and_mistral_compression_never_reaches_the_summarizer(
        kind, label, monkeypatch):
    """Only Codex compacts through Hermes: the other two compact in their own CLI.

    A linked Claude/Mistral row's Hermes transcript is a pointer with no messages, so the generic
    summarizer would be a billable LLM call over a projection nobody keeps plus a SQLite session
    split of a row that has no transcript. The refusal is a plain ValueError the compress RPC/slash
    error paths already render ("compress failed: …"), and ``compress_now`` must never be called.
    """
    import agent.conversation_compression_manual as manual

    monkeypatch.setattr(server, "_session_linked_foreign_agent", lambda _session: kind)
    monkeypatch.setattr(manual, "compress_now", lambda *_a, **_k: pytest.fail(
        "the generic summarizer must never run for a linked native row"))
    session = {"session_key": "linked", "cwd": "/home", "history": [], "history_version": 0,
               "history_lock": threading.Lock(), "agent": object()}

    with pytest.raises(ValueError) as caught:
        server._compress_session_history(session)

    assert label in str(caught.value)
    assert "compact in" in str(caught.value)
    # The MIN_MESSAGES guard must not be what stops it: the refusal is the linked KIND, not the
    # empty mirror (a long native thread with an empty local projection is the normal linked shape).
    assert session["history"] == []


def test_linked_compression_kind_is_read_from_every_agent_flag(tmp_path, monkeypatch):
    """The TUI reads the row's own flag for all three tools, not just Codex's."""
    db = open_persistence(profile_scope(home=tmp_path))
    try:
        for i, (flag, native) in enumerate((
                ("codex_linked_thread", "codex_thread_id"),
                ("claude_linked_thread", "claude_session_id"),
                ("mistral_linked_thread", "mistral_session_id"))):
            sid = f"row-{i}"
            seed_session(db, sid, "desktop",
                         model_config={flag: True, native: "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d"})

        @contextmanager
        def owner_db(_session):
            yield db

        monkeypatch.setattr(server, "_session_db", owner_db)
        assert server._session_linked_foreign_agent({"session_key": "row-0"}) == "codex"
        assert server._session_linked_foreign_agent({"session_key": "row-1"}) == "claude"
        assert server._session_linked_foreign_agent({"session_key": "row-2"}) == "mistral"
    finally:
        db.close()


def _profile_session(home, history=None, session_key="sid"):
    return {"session_key": session_key, "profile_home": str(home),
            "history": list(history if history is not None else [{"role": "user", "content": "keep"}]),
            "history_lock": threading.Lock()}


def test_unconfirmed_truncation_writes_nothing_before_consent(tmp_path):
    """An unconfirmed cut is refused WITHOUT opening writable persistence.

    The 4029 consent refusal used to be decided only after ``_session_db`` opened the
    profile's store, so an ordinary submit carrying stale truncation parameters created
    ``state.db``, the schema cache and the store's locks — and could migrate or repair —
    for a destructive operation the user never approved.
    """
    home = tmp_path / "profiles" / "work"
    home.mkdir(parents=True)
    session = _profile_session(home)

    before = sorted(str(path.relative_to(home)) for path in home.rglob("*"))
    error, fields = server._truncate_history_for_submit(
        "request", "sid", session, {"truncate_before_user_ordinal": 0}, None)

    assert error["error"]["code"] == 4029
    assert fields == {}
    assert session["history"] == [{"role": "user", "content": "keep"}]
    after = sorted(str(path.relative_to(home)) for path in home.rglob("*"))
    assert after == before, f"unconfirmed truncation wrote into the profile home: {after}"
    assert not (home / "state.db").exists()


def test_unconfirmed_truncation_on_a_linked_row_still_refuses_before_consent(tmp_path):
    """The provable-pointer refusal outranks the consent gate even through a read-only proof.

    Found without any monkeypatched store: the unconfirmed path proves the pointer through
    the profile's own store (read-only, so no content change, no schema cache, no migration)
    and answers 4008, not 4029.
    """
    home = tmp_path / "profiles" / "work"
    home.mkdir(parents=True)
    db = open_persistence(profile_scope(home=home))
    seed_session(db, "linked", "desktop", model_config={
        "codex_linked_thread": True, "codex_thread_id": "01a1c4a4-7a29-7011-8493-04445af16d6e"})
    seed_messages(db, "linked", {"role": "user", "content": "keep"})
    db.close()
    # Remove the cache the seeding wrote, so any recreation is the proof's own doing.
    (home / "cache" / "schema_columns.json").unlink()
    store_before = (home / "state.db").stat()

    session = _profile_session(home, session_key="linked")
    error, fields = server._truncate_history_for_submit(
        "request", "sid", session, {"truncate_before_user_ordinal": 0}, None)

    assert error["error"]["code"] == 4008
    assert "linked Codex" in error["error"]["message"]
    assert fields == {}
    assert session["history"] == [{"role": "user", "content": "keep"}]
    store_after = (home / "state.db").stat()
    assert (store_after.st_size, store_after.st_mtime_ns) == (store_before.st_size, store_before.st_mtime_ns), \
        "the pre-consent pointer proof wrote to state.db"
    assert not (home / "cache" / "schema_columns.json").exists(), \
        "the pre-consent pointer proof ran the writable schema reconciliation"
    verify = open_persistence(profile_scope(home=home))
    try:
        assert transcript_rows(verify, "linked")[0]["content"] == "keep"
    finally:
        verify.close()
