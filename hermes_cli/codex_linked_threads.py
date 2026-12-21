"""Discover and link native Codex threads without importing their transcript.

Codex is the authority for thread identity and history. The Hermes row only stores
a durable pointer; opening a history page never resumes or changes the thread.
"""

from __future__ import annotations

import json
import sqlite3
from contextlib import closing, contextmanager
from dataclasses import dataclass
from pathlib import Path
from uuid import UUID

from persistence.conversation.sessions import NewSession
from persistence.core.identity import SessionId
from session_rules.session_ids import new_session_id


def _thread_id(value):
    if not isinstance(value, str):
        raise ValueError("A Codex thread ID is required")
    try:
        canonical = str(UUID(value))
    except ValueError:
        raise ValueError("Invalid Codex thread ID") from None
    if value != canonical:
        raise ValueError("Invalid Codex thread ID")
    return canonical


def _page(cursor, limit):
    if cursor is not None and (not isinstance(cursor, str) or len(cursor) > 4096):
        raise ValueError("Invalid Codex page cursor")
    if type(limit) is not int or not 1 <= limit <= 100:
        raise ValueError("Invalid Codex page size")
    return {"cursor": cursor, "limit": limit}


def resolve_codex_home(profile_home=None) -> Path:
    """Resolve the Codex store owned by the active profile without starting app-server.

    The account-wide ``~/.codex`` fallback is a launch-profile default only. A routed secondary
    profile must name its own store, otherwise thread IDs and auth state could cross profile scope.
    A routed request must prove the owning profile's secret scope is bound — via its own stamp, or,
    for the process's own launch profile, via the unstamped bind that marks exactly that profile
    (``hermes_cli.foreign_linked_store._scope_proves_owning_profile``; the rule is shared so the two
    guards cannot drift).
    """
    from agent.secret_scope import (
        current_secret_scope_home, get_secret, is_multiplex_active, serves_routed_profile,
    )
    from hermes_cli.foreign_linked_store import _launch_home_key, _scope_proves_owning_profile
    from hermes_constants import get_hermes_home, hermes_home_key

    active_home = Path(get_hermes_home()).expanduser()
    target_home = Path(profile_home).expanduser() if profile_home is not None else active_home
    if not target_home.is_absolute() or not active_home.is_absolute():
        raise ValueError("Cannot resolve Codex history without an absolute owning profile")
    try:
        target_key, active_key = hermes_home_key(target_home), hermes_home_key(active_home)
    except (OSError, RuntimeError, ValueError) as exc:
        raise ValueError("Cannot resolve the owning profile for Codex history") from exc
    if target_key != active_key or not target_home.is_dir():
        raise ValueError("Codex history request is outside the active owning profile")

    launch_key = _launch_home_key("Cannot resolve the launch profile for Codex history")
    routed = is_multiplex_active() or serves_routed_profile()
    if routed and not _scope_proves_owning_profile(
            current_secret_scope_home(), target_key, launch_key):
        raise ValueError("Codex history has no secret scope for the owning profile")

    configured_codex_home = get_secret("CODEX_HOME")
    if isinstance(configured_codex_home, str) and configured_codex_home.strip():
        codex_home = Path(configured_codex_home).expanduser()
    else:
        if routed and target_key != launch_key:
            raise ValueError("The owning profile must configure its own CODEX_HOME for Codex history")
        codex_home = Path.home() / ".codex"
    if not codex_home.is_absolute():
        raise ValueError("CODEX_HOME must resolve to an absolute directory")
    try:
        codex_home = codex_home.resolve(strict=True)
    except OSError as exc:
        raise ValueError("The owning profile's Codex home is unavailable") from exc
    if not codex_home.is_dir():
        raise ValueError("The owning profile's Codex home is unavailable")
    return codex_home


@dataclass(frozen=True)
class CodexThreadRoute:
    model: str = ""
    effort: str = ""
    tier: str = ""


# A rollout can be hundreds of MB. Read a bounded tail and parse only native routing records.
_ROUTE_TAIL_BYTES = 8 * 1024 * 1024
_NATIVE_ROUTE_TOKEN_CHARS = 256


def _route_token(value) -> str:
    if isinstance(value, str) and len(value) <= _NATIVE_ROUTE_TOKEN_CHARS and value.isprintable():
        return value.strip()
    return ""


def _rollout_thread_route(path: Path, thread_id: str, indexed: CodexThreadRoute) -> CodexThreadRoute:
    with path.open("rb") as rollout:
        # The index supplies the path. Verify the rollout too before accepting a turn_context,
        # since that record carries a turn identity but no owning thread ID.
        first = rollout.readline(256 * 1024)
        if not first.endswith(b"\n"):
            return indexed
        metadata = json.loads(first)
        if (metadata.get("type") != "session_meta"
                or metadata.get("payload", {}).get("id") != thread_id):
            return indexed
        end = rollout.seek(0, 2)
        start = max(0, end - _ROUTE_TAIL_BYTES)
        rollout.seek(start)
        lines = rollout.read(end - start).split(b"\n")
    # Ignore the possibly truncated first record and any record still being appended.
    recent = None
    for line in reversed(lines[bool(start):-1]):
        if b'"thread_settings_applied"' not in line and b'"turn_context"' not in line:
            continue
        entry = json.loads(line)
        payload = entry.get("payload")
        if not isinstance(payload, dict):
            continue
        if entry.get("type") == "turn_context" and recent is None:
            recent = CodexThreadRoute(_route_token(payload.get("model")),
                                      _route_token(payload.get("effort")),
                                      _route_token(payload.get("service_tier")))
        elif (entry.get("type") == "event_msg" and payload.get("type") == "thread_settings_applied"
              and payload.get("thread_id") == thread_id):
            settings = payload.get("thread_settings")
            if not isinstance(settings, dict):
                continue
            route = CodexThreadRoute(_route_token(settings.get("model")),
                                     _route_token(settings.get("reasoning_effort")),
                                     _route_token(settings.get("service_tier")))
            return _combine_rollout_route(recent, route, indexed)
    return _combine_rollout_route(recent, CodexThreadRoute(), indexed)


def _combine_rollout_route(recent, settings: CodexThreadRoute, indexed: CodexThreadRoute) -> CodexThreadRoute:
    if recent is None:
        return CodexThreadRoute(settings.model or indexed.model, settings.effort or indexed.effort, settings.tier)
    # A newer context can record a different model or effort. In that case the older settings
    # cannot attest to the tier of the newer turn.
    same_model = not recent.model or not settings.model or recent.model == settings.model
    same_effort = not recent.effort or not settings.effort or recent.effort == settings.effort
    return CodexThreadRoute(recent.model or settings.model or indexed.model,
                            recent.effort or settings.effort or indexed.effort,
                            recent.tier or (settings.tier if same_model and same_effort else ""))


@contextmanager
def _codex_state_index(profile_home: Path):
    codex_home = resolve_codex_home(profile_home)
    state = (codex_home / "state_5.sqlite").resolve(strict=True)
    if state.parent != codex_home or not state.is_file():
        raise ValueError("The Codex state index is outside its home")
    with closing(sqlite3.connect(f"{state.as_uri()}?mode=ro", uri=True, timeout=0.05)) as db:
        yield db, codex_home


_CODEX_ROSTER_PAGE_SIZE = 256
_CODEX_THREAD_ID_GLOB = "-".join("[0-9a-f]" * size for size in (8, 4, 4, 4, 12))


def read_codex_subagent_roster(
    thread_id: str, *, profile_home: Path, after: str | None = None
) -> tuple[list[dict], str | None] | None:
    """Page direct children from the native index without opening their transcripts."""
    try:
        parent = _thread_id(thread_id)
        cursor = _thread_id(after) if after is not None else ""
        with _codex_state_index(profile_home) as (db, _):
            rows = db.execute("""
                SELECT DISTINCT edge.child_thread_id, child.model, child.reasoning_effort
                FROM thread_spawn_edges AS edge LEFT JOIN threads AS child ON child.id = edge.child_thread_id
                WHERE edge.parent_thread_id = ? AND edge.child_thread_id != ?
                  AND edge.child_thread_id > ? AND edge.child_thread_id GLOB ?
                ORDER BY edge.child_thread_id LIMIT ?
            """, (parent, parent, cursor, _CODEX_THREAD_ID_GLOB, _CODEX_ROSTER_PAGE_SIZE + 1)).fetchall()
    except sqlite3.OperationalError as exc:
        if not str(exc).startswith(("no such table:", "no such column:")):
            raise
        return None  # Older indexes can lack spawn edges; transcript events remain available.
    except (OSError, ValueError):
        return None  # Older indexes can lack spawn edges; transcript events remain available.
    next_cursor = rows[_CODEX_ROSTER_PAGE_SIZE - 1][0] if len(rows) > _CODEX_ROSTER_PAGE_SIZE else None
    roster = []
    for child_id, model, effort in rows[:_CODEX_ROSTER_PAGE_SIZE]:
        # The index's open/closed edge describes ownership, not whether the child finished.
        roster.append({"agent_thread_id": child_id, "model": _route_token(model),
                       "reasoning_effort": _route_token(effort)})
    return roster, next_cursor


def read_codex_thread_route(thread_id: str, *, profile_home: Path) -> CodexThreadRoute:
    """Read the linked thread's native route without opening a Codex session or reading a history page."""
    indexed = CodexThreadRoute()
    try:
        thread_id = _thread_id(thread_id)
        with _codex_state_index(profile_home) as (db, codex_home):
            row = db.execute("SELECT rollout_path, model, reasoning_effort FROM threads WHERE id = ?",
                             (thread_id,)).fetchone()
        if row is None:
            return indexed
        rollout_path, model, effort = row
        indexed = CodexThreadRoute(_route_token(model), _route_token(effort))
        rollout = Path(rollout_path).resolve(strict=True)
        relative = rollout.relative_to(codex_home)
        if relative.parts and relative.parts[0] in {"sessions", "archived_sessions"} and rollout.is_file():
            return _rollout_thread_route(rollout, thread_id, indexed)
    except (OSError, RuntimeError, ValueError, sqlite3.Error, AttributeError, TypeError):
        # Older clients and unavailable native stores may have no readable route metadata.
        pass
    return indexed


@contextmanager
def _codex_client(*, profile_home=None):
    from agent.transports.codex_app_server import CodexAppServerClient
    from agent.transports.codex_app_server_daemon import join_codex_daemon
    from hermes_constants import get_hermes_home, hermes_home_key
    from hermes_cli.codex_runtime_switch import get_configured_codex_binary
    from hermes_cli.config import load_config
    from terminal_backends.local import served_profile_child_env

    active_home = Path(get_hermes_home()).expanduser()
    target_home = Path(profile_home).expanduser() if profile_home is not None else active_home
    if not target_home.is_absolute() or not active_home.is_absolute():
        raise ValueError("Cannot resolve Codex history without an absolute owning profile")
    try:
        target_key, active_key = hermes_home_key(target_home), hermes_home_key(active_home)
    except (OSError, RuntimeError, ValueError) as exc:
        raise ValueError("Cannot resolve the owning profile for Codex history") from exc
    if target_key != active_key or not target_home.is_dir():
        raise ValueError("Codex history request is outside the active owning profile")

    codex_home = resolve_codex_home(target_home)

    # The shared daemon is the same store's owner and needs no child environment: a
    # read client that joins it skips the per-page ``codex app-server`` spawn entirely.
    # ``resolve_codex_home`` above already proved this home is the profile's own Codex
    # store, so the daemon there is the one these threads live in.
    peer = join_codex_daemon(str(codex_home))
    if peer is not None:
        try:
            yield peer
        finally:
            peer.close()
        return

    # History reads need the profile's Codex auth/config files, but no Hermes provider key or
    # launch-profile dotenv residue. CODEX_HOME is selected from the active profile scope above,
    # then set explicitly after constructing the target-owned child environment.
    child_env = served_profile_child_env(target_home=target_home, inherit_credentials=False)
    child_env.pop("CODEX_HOME", None)
    with CodexAppServerClient(
        codex_bin=get_configured_codex_binary(load_config()), codex_home=str(codex_home),
        base_env=child_env, inherit_credentials=False, read_only=True,
        # A native history page can contain full tool payloads. Bound its single JSON line before
        # json.loads allocates it; the projector applies tighter per-trace display bounds afterward.
        max_response_line_bytes=32 * 1024 * 1024,
    ) as client:
        client.initialize(client_name="hermes", client_title="Hermes Agent")
        yield client


def list_codex_threads(cursor=None, limit=25):
    params = {**_page(cursor, limit), "sortKey": "updated_at", "sortDirection": "desc",
              "sourceKinds": ["cli", "vscode", "exec", "appServer", "subAgent", "subAgentReview",
                              "subAgentCompact", "subAgentThreadSpawn", "subAgentOther", "unknown"]}
    with _codex_client() as client:
        result = client.request("thread/list", params)
    from hermes_cli.codex_linked_history import _safe_native_text

    rows = []
    for row in result.get("data", []):
        try:
            thread_id = _thread_id(row.get("id"))
        except (AttributeError, ValueError):
            continue
        source = row.get("source")
        if not isinstance(source, str):
            source = None
        raw_title = row.get("name") or "Codex thread"
        title = _safe_native_text(raw_title[:512] if isinstance(raw_title, str) else "Codex thread")[:180]
        # Native previews contain raw assistant replies. There is no owning Hermes turn policy
        # available before a thread is linked, so discovery deliberately exposes no preview text.
        preview = ""
        cwd = row.get("cwd")
        if not isinstance(cwd, str) or len(cwd) > 4096:
            cwd = None
        updated_at = row.get("updatedAt")
        if type(updated_at) is not int or not 0 <= updated_at < 2**63:
            updated_at = None
        rows.append({"id": thread_id, "title": title or "Codex thread",
                     "cwd": cwd, "updated_at": updated_at,
                     "preview": preview, "source": source[:64] if source else None})
    next_cursor = result.get("nextCursor")
    if next_cursor is not None and (not isinstance(next_cursor, str) or len(next_cursor) > 4096):
        raise ValueError("Codex returned an invalid thread cursor")
    return {"threads": rows, "next_cursor": next_cursor}


def read_codex_history(thread_id, cursor=None, limit=50, sort_direction="asc", client=None):
    """One native turn page; ``itemsView="full"`` is already the richest view Codex serves.

    ``TurnItemsView`` (app-server v2 schema) offers only ``notLoaded``, ``summary`` and ``full``,
    and ``full`` is documented as "every ThreadItem available from persisted app-server history".
    There is no reasoning detail flag beyond it: ``thread/items/list`` returns the same
    ``ThreadItemEntry`` shape (`deferOutput` covers command/MCP *output* only) and the experimental
    ``thread/items/read`` returns a reasoning item byte-identical to this page's.

    Reasoning text can therefore only arrive when Codex GENERATED it. ``TurnStartParams.summary``
    ("Override the reasoning summary for this turn and subsequent turns") is echoed per turn in the
    rollout's ``turn_context.summary``: on a profile whose value is ``none`` every reasoning item is
    recorded with ``summary: []`` and ``content: []`` — in the live ``item/completed`` stream, in
    ``ReasoningItem`` events (``summary_text``/``raw_content``), and in every history view alike.
    Nothing in this module can recover text that was never produced, and nothing here decodes
    ``encrypted_content``.
    """
    if sort_direction not in ("asc", "desc"):
        raise ValueError("Invalid Codex history direction")
    params = {**_page(cursor, limit), "threadId": _thread_id(thread_id),
              "sortDirection": sort_direction, "itemsView": "full"}
    if client is not None:
        result = client.request("thread/turns/list", params)
    else:
        with _codex_client() as active_client:
            result = active_client.request("thread/turns/list", params)
    return {"turns": result.get("data", []), "next_cursor": result.get("nextCursor")}


def link_codex_thread(thread_id, store, profile):
    """Create one profile-scoped pointer per native thread, atomically and idempotently."""
    from hermes_cli.codex_linked_history import _safe_native_text

    thread_id = _thread_id(thread_id)
    with _codex_client() as client:
        thread = client.request("thread/read", {"threadId": thread_id}).get("thread") or {}
    if thread.get("id") != thread_id:
        raise ValueError("Codex did not return the requested thread")
    if thread.get("ephemeral"):
        raise ValueError("An ephemeral Codex thread cannot be linked")
    session_id = new_session_id(hex_len=12)
    raw_title = thread.get("name")
    title = _safe_native_text(raw_title[:512] if isinstance(raw_title, str) else "Codex thread")[:180].strip()
    title = title or "Codex thread"
    if title == "Bot Chat":
        title = f"Bot Chat (Codex {thread_id[-6:]})"
    cwd = thread.get("cwd")
    if not isinstance(cwd, str) or not Path(cwd).is_absolute() or not Path(cwd).is_dir():
        raise ValueError("The Codex thread's working directory is unavailable")
    config = {"codex_thread_id": thread_id, "codex_linked_thread": True, "api_mode": "codex_app_server"}
    if thread.get("modelProvider") == "openai":
        config["provider"] = "openai"
    model = thread.get("model")
    if model is not None and not isinstance(model, str):
        raise ValueError("Codex returned an invalid model")
    spec = NewSession(session_id=SessionId(session_id), source="desktop", cwd=cwd,
                      model=model, model_config=config, profile_name=profile)
    linked_id, already_linked = store.sessions.link_codex_session(spec, title, thread_id)
    return {"session_id": linked_id, "already_linked": already_linked}
