"""Deliver one Hermes prompt to a LIVE Claude Code session over its own messaging socket.

A linked Claude session that is still open in Claude Code cannot be continued with
``claude -p --resume <id>``: the CLI either refuses it or "starts a copy" under a different
session id (Claude Code 2.1.333), which is the fork the pointer model exists to prevent
(anthropics/claude-code#97833). Claude Code instead exposes one Unix-domain socket per live
session, and a frame written there is queued into that session's own prompt queue **without
touching the transcript** — the concurrency this module exists for.

Protocol (observed on Claude Code 2.1.328 on this host in an earlier disposable-session probe, and
re-checked against the 2.1.333 bundle's UDS inbox):

* Registry: ``<CLAUDE_CONFIG_DIR or ~/.claude>/sessions/<pid>.json`` holds ``sessionId``,
  ``messagingSocketPath``, ``startedAt`` and ``procStart`` (``/proc/<pid>/stat`` field 22). A row
  only counts while its PID is still the same process — the start token is the PID-reuse guard.
* Inbox: newline-delimited JSON, 1 MiB line cap, 30 s first-line deadline. We send
  ``{"type": "user", "message": {"role": "user", "content": ...}, "priority": "next",
  "msg_id": ..., "msgV": 1, "from": "uds:<our reply socket>"}``.
* Receipts: the receiver dials our reply socket for a ``peer_message_status`` control frame
  (``held``/``denied``/``refused``/``expired``/``delivered``/``dropped``) naming our ``msg_id``.
  A clean accept sends no receipt, so the native transcript's own ``origin.msg_id`` record is the
  delivery proof.
* Auth: ``authRequired`` is Windows-only (``rXr()`` in the bundle returns ``os == "windows"``);
  POSIX accepts unauthenticated peer frames, so this module never reads the ``.key`` file and
  never has to model its layout. Windows has no Unix sockets here, so the caller falls back to
  the sequential resume path.
* Reply namespace: the receiver only routes receipts to ``<pid>.sock`` in its own allowlisted
  directories (``$XDG_RUNTIME_DIR/cc-socks``, ``/tmp/cc-socks-<uid>``,
  ``/run/user/<uid>/cc-socks``). A reply socket anywhere else would make every hold/refusal
  silent, so :class:`_ReplyServer` refuses rather than send into a void it cannot hear.

Design rules:

* The registry and the transcript belong to another process: every read is tolerant of a torn
  write, a vanished process and a mid-rewrite file. This module writes only its own reply socket.
* Liveness is kernel truth, not a filename: PID existence plus the start token, never a stale row.
* A registry that could not be read completely is UNCERTAIN, never absent: ``--resume`` against a
  session a live Claude Code process still owns forks its transcript (anthropics/claude-code#97833),
  so the linked-turn caller refuses instead of guessing.
* The prompt is delivered verbatim; the receiver wraps it for its own model ("Another Claude
  session sent a message: ..."), which is its contract, not text Hermes invents.
"""

from __future__ import annotations

import contextlib
import errno
import json
import os
import re
import socket
import stat
import threading
import time
import uuid
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable, Iterable

#: Wire values the receiver's ``peer_message_status`` control frames carry.
RECEIPT_HELD = "held"
RECEIPT_DELIVERED = "delivered"
RECEIPT_DENIED = "denied"
RECEIPT_EXPIRED = "expired"
RECEIPT_REFUSED = "refused"
RECEIPT_DROPPED = "dropped"

#: Typed error codes this module raises; ``agent/linked_foreign_turn`` renders their fix text.
PEER_NOT_LIVE = "claude_peer_not_live"
PEER_SOCKET_MISSING = "claude_peer_socket_missing"
PEER_CONNECT_FAILED = "claude_peer_connect_failed"
PEER_HELD = "claude_peer_held"
PEER_REFUSED = "claude_peer_refused"
PEER_DROPPED = "claude_peer_dropped"
PEER_NO_REPLY_SOCKET = "claude_peer_no_reply_socket"
PEER_SEND_FAILED = "claude_peer_send_failed"
PEER_CANCELLED = "claude_peer_cancelled"

#: Receipt outcomes that mean the message did NOT reach the agent. ``expired(refused)`` arrives as
#: ``refused`` from the receiver, and an unknown status is treated as a refusal rather than a win.
_RECEIPT_ERROR_CODES: dict[str, str] = {
    RECEIPT_HELD: PEER_HELD,
    RECEIPT_DENIED: PEER_REFUSED,
    RECEIPT_REFUSED: PEER_REFUSED,
    RECEIPT_EXPIRED: PEER_REFUSED,
    RECEIPT_DROPPED: PEER_DROPPED,
}

#: Wire frame cap: the receiver destroys a connection whose line exceeds 1 MiB. Keep a margin for
#: JSON overhead so the limit is ours, not a dropped connection.
_MAX_FRAME_BYTES = 1024 * 1024 - 2048

#: How long to wait for a receipt before treating silence as a clean accept. The receiver only
#: receipts a hold/denial/drop, so a successful send is normally silent; a successful send also
#: stops waiting as soon as the transcript carries our ``msg_id`` (``landed`` below).
DEFAULT_RECEIPT_WAIT_SECONDS = 2.5

#: How long one receipt CONNECTION may idle before we stop reading it (frame-per-connection).
_RECEIPT_CONN_IDLE_S = 1.0

#: Bound on one receipt frame set.
_RECEIPT_MAX_BYTES = 256 * 1024

#: Connect/send timeout for the receiver's inbox.
_CONNECT_TIMEOUT_S = 5.0

#: The reply socket namespace is Claude Code's, not Hermes scratch space: these are the dirs its
#: reply-address validator accepts (bundle ``rz``), and the basename shape it expects is
#: ``<pid>.sock``.
_REPLY_DIR_MODE = 0o700
_REPLY_SOCKET_MODE = 0o600
_REPLY_SWEEP_MAX = 32
_REPLY_SOCKET_LOCK = threading.Lock()
_REPLY_SOCKET_LOCK_TIMEOUT_S = 10.0

_POLL_SECONDS = 0.05
_REPLY_SOCK_NAME = re.compile(r"^(\d+)\.sock$")
#: A registry row is a few hundred bytes; a huge file there is not one, so don't read it whole.
_MAX_REGISTRY_BYTES = 64 * 1024
_MAX_REGISTRY_ROWS = 256


class ClaudePeerError(RuntimeError):
    """A typed refusal from the peer path; ``code`` is a stable wire value.

    ``receipt`` carries the receiver's final ``peer_message_status`` verdict when one arrived, so
    the linked-turn caller can surface the real outcome ("held for the user's approval") instead
    of pretending the send succeeded.
    """

    def __init__(self, code: str, detail: str, *, receipt: str | None = None) -> None:
        self.code = code
        self.detail = detail
        self.receipt = receipt
        super().__init__(f"{code}: {detail}")


@dataclass(frozen=True)
class LiveClaudeSession:
    """One live Claude Code session as its registry row describes it."""

    pid: int
    session_id: str
    #: ``""`` when the live row carries no usable ``messagingSocketPath`` (2.1.333 normalizes an
    #: absent socket to the empty string). The session is still OPEN; only the peer route is
    #: unavailable, and the caller must refuse rather than fall back to a forking ``--resume``.
    socket_path: str
    cwd: str | None
    status: str | None
    kind: str | None
    started_at_ms: int | None
    registry_mtime: float


#: Liveness verdicts. ``absent`` is the only state that licenses the sequential ``--resume``;
#: ``uncertain`` means the registry could not be read completely, and guessing "absent" there
#: would resume a thread a live Claude Code process still owns (anthropics/claude-code#97833).
LIVENESS_LIVE = "live"
LIVENESS_ABSENT = "absent"
LIVENESS_UNCERTAIN = "uncertain"


@dataclass(frozen=True)
class ClaudeLiveness:
    """Whether one native Claude session is live, provably absent, or cannot be decided.

    ``uncertain`` is the safety valve the ``--resume`` fork makes necessary: a torn row for a
    running process, an unlistable registry, or a row past the scan window cannot prove a
    session is gone, so the linked-turn caller refuses instead of spawning a second CLI.
    """

    state: str
    session: LiveClaudeSession | None = None
    detail: str = ""


@dataclass(frozen=True)
class _RegistryScan:
    """One pass over the live-session registry: the rows found and why it may be incomplete."""

    rows: list[LiveClaudeSession]
    uncertain: str


@dataclass(frozen=True)
class PeerSendResult:
    """How one peer send ended.

    ``sent`` means the frame reached the receiver's inbox and no refusal receipt arrived; the
    transcript's ``origin.msg_id`` record is the delivery proof. ``delivered`` means the receiver
    explicitly confirmed it (a lifted hold).
    """

    msg_id: str
    status: str
    receipt: dict | None
    live: LiveClaudeSession


def resolve_claude_sessions_dir(profile_home: Any = None) -> Path:
    """The live-session registry dir owned by this profile's Claude install.

    Claude's own state dir (``CLAUDE_CONFIG_DIR`` or ``~/.claude``) + ``sessions``. Profile
    scoping is :func:`hermes_cli.foreign_linked_store.resolve_foreign_store`'s, so a routed
    profile reads only the Claude config dir it configured.
    """
    from hermes_cli.foreign_linked_store import resolve_foreign_store

    return resolve_foreign_store("CLAUDE_CONFIG_DIR", (".claude",), "sessions", profile_home)


def _posix_sockets() -> bool:
    """True on the only platforms whose Claude Code build exposes a Unix-domain inbox."""
    return os.name == "posix"


def _current_uid() -> int | None:
    """This process's uid, or ``None`` where the platform has no Unix sockets."""
    getter = getattr(os, "getuid", None)
    uid = getter() if callable(getter) else None
    return uid if isinstance(uid, int) else None


def list_live_claude_sessions(profile_home: Any = None) -> list[LiveClaudeSession]:
    """Every live Claude session this profile's registry knows, newest first.

    A registry file only proves a session WAS live: the PID must still exist, and its start token
    must match the row (a recycled PID is a different process). Claude removes the row on a clean
    exit, so a remaining row for a dead PID is a crashed session and must not be messaged.

    A live row without a usable ``messagingSocketPath`` is still returned: the session is OPEN,
    it just cannot be reached over the peer socket. Callers that must choose between the peer
    route and ``--resume`` use :func:`claude_session_liveness`, which keeps a provably absent
    session apart from a registry that could not be read completely.
    """
    return list(_scan_registry(profile_home).rows)


def live_claude_session(session_id: str, profile_home: Any = None) -> LiveClaudeSession | None:
    """The live registry row for one canonical Claude session id, or ``None`` when not live."""
    from hermes_cli.foreign_linked_store import foreign_session_uuid

    try:
        native = foreign_session_uuid(session_id)
    except ValueError:
        return None
    return next((row for row in list_live_claude_sessions(profile_home)
                 if row.session_id == native), None)


def claude_session_liveness(session_id: str, profile_home: Any = None) -> ClaudeLiveness:
    """Classify one session as live, provably absent, or uncertain.

    ``absent`` is a claim only a COMPLETE read may make. When the registry cannot be listed, a
    row belonging to a running process cannot be parsed, or this session's row may sit past the
    scan window, the honest answer is ``uncertain``: the caller must refuse rather than resume,
    because resuming a live session starts a copy under a new id.
    """
    from hermes_cli.foreign_linked_store import foreign_session_uuid

    try:
        native = foreign_session_uuid(session_id)
    except ValueError:
        return ClaudeLiveness(LIVENESS_ABSENT, detail="not a canonical Claude session id")
    scan = _scan_registry(profile_home)
    row = next((row for row in scan.rows if row.session_id == native), None)
    if row is not None:
        return ClaudeLiveness(LIVENESS_LIVE, session=row)
    if scan.uncertain:
        return ClaudeLiveness(LIVENESS_UNCERTAIN, detail=scan.uncertain)
    return ClaudeLiveness(LIVENESS_ABSENT)


def _scan_registry(profile_home: Any = None) -> _RegistryScan:
    """Read the profile's live-session registry once, bounded and tolerant of a torn write."""
    if not _posix_sockets():
        return _RegistryScan([], "")
    try:
        sessions_dir = resolve_claude_sessions_dir(profile_home)
    except (OSError, ValueError):
        # No registry directory is the normal state of a host where Claude Code is not running;
        # it is not a partially-read registry, so it proves nothing about a live row.
        return _RegistryScan([], "")
    try:
        entries = [path for path in sessions_dir.iterdir() if path.suffix == ".json"]
    except OSError as exc:
        return _RegistryScan([], "Claude Code's session registry could not be listed "
                                 f"({_errno_token(exc)})")
    entries.sort(key=lambda path: path.name)
    uncertain = ""
    if len(entries) > _MAX_REGISTRY_ROWS:
        uncertain = (f"Claude Code's session registry holds {len(entries)} rows, more than the "
                     f"{_MAX_REGISTRY_ROWS} Hermes scans")
    rows: list[LiveClaudeSession] = []
    for path in entries[:_MAX_REGISTRY_ROWS]:
        pid = _registry_pid(path)
        if pid is None or pid <= 1:
            continue
        row = _read_registry_row(path)
        if row is None:
            if _pid_alive(pid):
                uncertain = uncertain or (f"a Claude session registry row for pid {pid} could "
                                          "not be read")
            continue
        if not _same_process(pid, row):
            continue
        session = _live_row_session(pid, row, path)
        if session is None:
            # A live process whose row names no usable session id cannot be ruled out as ours.
            uncertain = uncertain or (f"a Claude session registry row for pid {pid} has no "
                                      "readable session id")
            continue
        rows.append(session)
    rows.sort(key=lambda row: (row.started_at_ms or 0, row.registry_mtime), reverse=True)
    return _RegistryScan(rows, uncertain)


def _live_row_session(pid: int, row: dict, path: Path) -> LiveClaudeSession | None:
    """One live registry row as a session, or ``None`` when it names no usable session.

    ``messagingSocketPath`` absent or ``""`` is NOT "not live": Claude Code 2.1.333 normalizes
    an absent socket to the empty string while the session is still open. The row is returned
    with an empty path, and the peer send then refuses it as socket-missing instead of letting
    the turn fall through to a second CLI.
    """
    session_id = _canonical_session_id(row.get("sessionId"))
    if session_id is None:
        return None
    sock = row.get("messagingSocketPath")
    try:
        mtime = path.stat().st_mtime
    except OSError:
        mtime = 0.0
    started = row.get("startedAt")
    return LiveClaudeSession(
        pid=pid, session_id=session_id, socket_path=sock if isinstance(sock, str) else "",
        cwd=row.get("cwd") if isinstance(row.get("cwd"), str) else None,
        status=row.get("status") if isinstance(row.get("status"), str) else None,
        kind=row.get("kind") if isinstance(row.get("kind"), str) else None,
        started_at_ms=started if isinstance(started, int) and not isinstance(started, bool)
        and started > 0 else None,
        registry_mtime=mtime)


def _registry_pid(path: Path) -> int | None:
    """The canonical PID encoded by ``<pid>.json``; ``None`` for a name Claude would not write."""
    stem = path.name.removesuffix(".json")
    if not stem.isdigit():
        return None
    return int(stem)


def _canonical_session_id(value: Any) -> str | None:
    """A registry ``sessionId`` in canonical UUID form, or ``None`` when it is not one."""
    from hermes_cli.foreign_linked_store import foreign_session_uuid

    try:
        return foreign_session_uuid(value)
    except ValueError:
        return None


def _read_registry_row(path: Path) -> dict | None:
    """Parse one registry JSON file, tolerant of a mid-rewrite torn state and bounded in size."""
    try:
        with path.open("rb") as handle:
            raw = handle.read(_MAX_REGISTRY_BYTES)
    except OSError:
        return None
    try:
        obj = json.loads(raw.decode("utf-8", errors="strict"))
    except (ValueError, UnicodeDecodeError):
        return None
    return obj if isinstance(obj, dict) else None


def _pid_alive(pid: int) -> bool:
    """PID liveness through psutil (the repo's footgun-safe answer to ``os.kill(pid, 0)``)."""
    try:
        import psutil

        return psutil.pid_exists(int(pid))
    except (ImportError, ValueError, OSError):
        return False


def _proc_start_token(pid: int) -> str | None:
    """``/proc/<pid>/stat`` field 22 (starttime ticks), the value Claude stores as ``procStart``."""
    try:
        raw = Path(f"/proc/{pid}/stat").read_text(encoding="utf-8", errors="replace")
    except OSError:
        return None
    close = raw.rfind(")")
    if close < 0:
        return None
    fields = raw[close + 2:].split()
    return fields[19] if len(fields) > 19 else None


def _same_process(pid: int, row: dict) -> bool:
    """True when *pid* is alive AND is the process the registry row was written for.

    ``procStart`` is Claude's own PID-reuse guard (it reads the same ``/proc`` field). Where the
    platform has no ``/proc`` this degrades to a liveness check, never to a guess that a live
    unrelated process owns the session.
    """
    if not _pid_alive(pid):
        return False
    expected = row.get("procStart")
    if isinstance(expected, str) and expected:
        actual = _proc_start_token(pid)
        if actual is not None and actual != expected:
            return False
    return True


def _socket_is_sendable(path: str) -> bool:
    """True when *path* is an absolute Unix socket and not a symlink planted at that name."""
    if not os.path.isabs(path):
        return False
    try:
        info = os.lstat(path)
    except OSError:
        return False
    return stat.S_ISSOCK(info.st_mode)


def _reply_dir_candidates() -> tuple[Path, ...]:
    """Claude's allowed reply directories for this user, most preferred first.

    ``$XDG_RUNTIME_DIR/cc-socks`` is the receiver's own first choice; ``/tmp/cc-socks-<uid>`` is
    its cross-directory fallback (the validator accepts both, see the module docstring).
    """
    uid = _current_uid()
    if uid is None:
        return ()
    directories: list[Path] = []
    runtime = os.environ.get("XDG_RUNTIME_DIR")
    if isinstance(runtime, str) and os.path.isabs(runtime):
        directories.append(Path(runtime) / "cc-socks")
    directories.append(Path(f"/tmp/cc-socks-{uid}"))  # no-tmp: ok -- Claude Code's own reply dir
    directories.append(Path(f"/run/user/{uid}/cc-socks"))
    return tuple(dict.fromkeys(directories))


class _ReplyServer:
    """Our receipts endpoint: a UDS named ``<pid>.sock`` in one of the receiver's reply dirs.

    The receiver dials us back on a NEW connection to this path for each receipt. The name and
    directory are not cosmetic: its validator refuses anything else, and a refused receipt means a
    held or dropped message would look delivered.
    """

    def __init__(self) -> None:
        self.path: Path | None = None
        self.server: socket.socket | None = None

    def open(self) -> Path:
        uid = _current_uid()
        if uid is None:
            raise ClaudePeerError(PEER_NO_REPLY_SOCKET,
                                  "this platform has no Unix-domain peer socket")
        for directory in _reply_dir_candidates():
            if not _prepare_reply_dir(directory, uid):
                continue
            bound = _bind_reply_socket(directory, uid)
            if bound is None:
                continue
            self.path, self.server = bound
            return self.path
        raise ClaudePeerError(
            PEER_NO_REPLY_SOCKET,
            "no allowed Claude reply directory was usable (checked the receiver's socket namespace)")

    def close(self) -> None:
        if self.server is not None:
            with contextlib.suppress(OSError):
                self.server.close()
            self.server = None
        if self.path is not None:
            with contextlib.suppress(OSError):
                self.path.unlink()
            self.path = None


def _prepare_reply_dir(directory: Path, uid: int) -> bool:
    """Create/verify one reply dir: a real directory owned by us, mode 0700, never a symlink."""
    try:
        directory.mkdir(mode=_REPLY_DIR_MODE, parents=True, exist_ok=True)
        info = directory.lstat()
    except OSError:
        return False
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != uid:
        return False
    if stat.S_IMODE(info.st_mode) != _REPLY_DIR_MODE:
        try:
            os.chmod(directory, _REPLY_DIR_MODE)
        except OSError:
            return False
    return True


def _bind_reply_socket(directory: Path, uid: int) -> tuple[Path, socket.socket] | None:
    """Bind ``<pid>.sock`` in *directory*; a foreign or non-socket occupant is left alone."""
    _sweep_stale_reply_sockets(directory, uid)
    path = directory / f"{os.getpid()}.sock"
    if not _clear_own_reply_path(path, uid):
        return None
    server = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    try:
        server.bind(str(path))
        os.chmod(path, _REPLY_SOCKET_MODE)
        server.listen(8)
        server.settimeout(0.2)
    except OSError:
        with contextlib.suppress(OSError):
            server.close()
        with contextlib.suppress(OSError):
            path.unlink()
        return None
    return path, server


def _clear_own_reply_path(path: Path, uid: int) -> bool:
    """Remove a stale ``<our pid>.sock``; refuse a regular file or a foreign-owned socket."""
    try:
        info = path.lstat()
    except FileNotFoundError:
        return True
    except OSError:
        return False
    if not stat.S_ISSOCK(info.st_mode) or info.st_uid != uid:
        return False
    try:
        path.unlink()
    except OSError:
        return False
    return True


def _sweep_stale_reply_sockets(directory: Path, uid: int) -> None:
    """Drop ``<pid>.sock`` leftovers whose process is gone (a crashed sender leaves them)."""
    try:
        entries = list(directory.iterdir())
    except OSError:
        return
    for path in entries[:_REPLY_SWEEP_MAX]:
        match = _REPLY_SOCK_NAME.match(path.name)
        if match is None:
            continue
        pid = int(match.group(1))
        if pid == os.getpid() or _pid_alive(pid):
            continue
        try:
            info = path.lstat()
        except OSError:
            continue
        if stat.S_ISSOCK(info.st_mode) and info.st_uid == uid:
            with contextlib.suppress(OSError):
                path.unlink()


def send_peer_prompt(
    session_id: str,
    prompt: str,
    *,
    profile_home: Any = None,
    reply_wait_s: float = DEFAULT_RECEIPT_WAIT_SECONDS,
    cancel_event: Any = None,
    landed: Callable[[str], bool] | None = None,
) -> PeerSendResult:
    """Append *prompt* to a LIVE Claude session through its messaging socket.

    Returns :class:`PeerSendResult` when the frame was accepted. Raises :class:`ClaudePeerError`
    for a held/denied/refused/dropped receipt and for transport failures (no live session, socket
    gone, connect refused, no usable reply socket).

    *landed* is polled with the minted ``msg_id`` while waiting: the linked-turn caller answers it
    from the native transcript's ``origin.msg_id`` record, which lets a fast delivery return in
    milliseconds instead of waiting out ``reply_wait_s`` for a receipt that a clean accept never
    sends. *cancel_event* is checked before the frame is written; once it is written the message
    is delivered and cancelling no longer turns the send into a failure.

    Never writes the transcript, the registry, or any ``~/.claude`` file: the live claude owns the
    append. That is the concurrency this channel exists for.
    """
    _require_posix_send(prompt, cancel_event)
    live = live_claude_session(session_id, profile_home)
    if live is None:
        raise ClaudePeerError(PEER_NOT_LIVE,
                              f"Claude session {session_id} has no live process on this host")
    if not _socket_is_sendable(live.socket_path):
        raise ClaudePeerError(PEER_SOCKET_MISSING,
                              "the live session's messaging socket is gone")
    msg_id = str(uuid.uuid4())
    frame = _peer_frame(prompt, msg_id)
    _require_frame_size(_encode_frame(frame))
    receipts: list[dict] = []
    if not _REPLY_SOCKET_LOCK.acquire(timeout=_REPLY_SOCKET_LOCK_TIMEOUT_S):
        raise ClaudePeerError(PEER_SEND_FAILED,
                              "another send is using this process's Claude reply socket")
    try:
        reply = _ReplyServer()
        try:
            reply_path = reply.open()
            frame["from"] = f"uds:{reply_path}"
            encoded = _encode_frame(frame)
            _require_frame_size(encoded)
            _start_receipt_reader(reply, msg_id, receipts, reply_wait_s)
            _deliver(live.socket_path, encoded)
            _await_delivery(receipts, reply_wait_s, cancel_event, landed, msg_id)
        finally:
            reply.close()
    finally:
        _REPLY_SOCKET_LOCK.release()
    return _receipt_result(msg_id, live, receipts)


def _require_posix_send(prompt: str, cancel_event: Any) -> None:
    """The pre-flight checks: platform, prompt, and an early cancellation.

    Cancelling here means nothing was sent; after :func:`_deliver` the message is already in the
    receiver's queue and a cancellation only stops Hermes from waiting for its answer.
    """
    if not _posix_sockets():
        raise ClaudePeerError(PEER_NOT_LIVE,
                              "live Claude sessions are only reachable on this platform "
                              "through the native CLI")
    if not isinstance(prompt, str) or not prompt.strip():
        raise ClaudePeerError(PEER_SEND_FAILED, "a peer prompt must be non-empty text")
    if _cancelled(cancel_event):
        raise ClaudePeerError(PEER_CANCELLED, "the peer send was cancelled before it was written")


def _peer_frame(prompt: str, msg_id: str) -> dict[str, Any]:
    """The exact user frame the receiver's UDS inbox parses (priority ``next``: queue, don't fork)."""
    return {"type": "user", "message": {"role": "user", "content": prompt},
            "priority": "next", "msg_id": msg_id, "msgV": 1}


def _require_frame_size(encoded: bytes) -> None:
    """Refuse a prompt the receiver would drop for exceeding its 1 MiB line cap."""
    if len(encoded) > _MAX_FRAME_BYTES:
        raise ClaudePeerError(PEER_SEND_FAILED, "the prompt exceeds the peer frame size limit")


def _encode_frame(frame: dict[str, Any]) -> bytes:
    """One NDJSON line, UTF-8, with no embedded newline."""
    return (json.dumps(frame, separators=(",", ":"), ensure_ascii=False) + "\n").encode("utf-8")


def _start_receipt_reader(reply: _ReplyServer, msg_id: str, receipts: list[dict],
                          reply_wait_s: float) -> None:
    """Drain receipt connections on a context-bound thread until the reply window closes."""
    server = reply.server
    if server is None:  # pragma: no cover - open() binds before it returns
        raise ClaudePeerError(PEER_NO_REPLY_SOCKET, "the reply socket was not bound")
    deadline = time.monotonic() + max(0.0, float(reply_wait_s))

    def on_frame(frame: dict) -> None:
        if _receipt_matches(frame, msg_id):
            receipts.append(frame)

    # HX012: the reader thread must inherit this turn's profile scope, not the default one.
    from agent.memory_provider import spawn_context_thread

    spawn_context_thread(
        _drain_receipts, name="claude-peer-receipts",
        args=(server, deadline, on_frame)).start()


def _deliver(socket_path: str, encoded: bytes) -> None:
    """Connect to the receiver's inbox and write exactly one frame."""
    client = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    client.settimeout(_CONNECT_TIMEOUT_S)
    try:
        client.connect(socket_path)
        client.sendall(encoded)
    except OSError as exc:
        raise ClaudePeerError(
            PEER_CONNECT_FAILED,
            f"cannot reach the live session's messaging socket ({_errno_token(exc)})") from None
    finally:
        with contextlib.suppress(OSError):
            client.close()


def _await_delivery(receipts: list[dict], reply_wait_s: float, cancel_event: Any,
                    landed: Callable[[str], bool] | None, msg_id: str) -> None:
    """Wait for a refusal receipt, a delivery proof, a cancellation, or the reply window's end."""
    deadline = time.monotonic() + max(0.0, float(reply_wait_s))
    while time.monotonic() < deadline and not receipts:
        if landed is not None and _landed(landed, msg_id):
            return
        if _cancelled(cancel_event):
            return
        time.sleep(_POLL_SECONDS)


def _landed(probe: Callable[[str], bool], msg_id: str) -> bool:
    """A caller's delivery probe; its failure means "not yet", never a failed send."""
    try:
        return bool(probe(msg_id))
    except Exception:  # health: allow BLE001 -- a transcript read must not fail the delivery
        return False


def _cancelled(cancel_event: Any) -> bool:
    """True when the caller's cancellation flag is set (any ``is_set()``-shaped object)."""
    checker = getattr(cancel_event, "is_set", None)
    return bool(checker()) if callable(checker) else False


def _receipt_result(msg_id: str, live: LiveClaudeSession,
                    receipts: Iterable[dict]) -> PeerSendResult:
    """Map the first receipt to a result or a typed refusal."""
    receipt = next(iter(receipts), None)
    if receipt is None:
        return PeerSendResult(msg_id=msg_id, status="sent", receipt=None, live=live)
    status = receipt.get("status")
    if status == RECEIPT_DELIVERED:
        return PeerSendResult(msg_id=msg_id, status=RECEIPT_DELIVERED, receipt=receipt, live=live)
    reported = status if isinstance(status, str) else "unknown"
    code = _RECEIPT_ERROR_CODES.get(reported, PEER_REFUSED)
    raise ClaudePeerError(
        code, str(receipt.get("reason") or f"the receiving session reported {reported}"),
        receipt=reported)


def _drain_receipts(server: socket.socket, deadline_s: float,
                    on_frame: Callable[[dict], None]) -> None:
    """Accept receipt connections and dispatch complete NDJSON frames until the deadline."""
    while time.monotonic() < deadline_s:
        try:
            conn, _ = server.accept()
        except TimeoutError:
            continue
        except OSError:
            return  # the reply socket was closed; nothing more can arrive
        with conn:
            _read_receipt_connection(conn, deadline_s, on_frame)


def _read_receipt_connection(conn: socket.socket, deadline_s: float,
                             on_frame: Callable[[dict], None]) -> None:
    """Read one receipt connection: NDJSON frames, bounded bytes, bounded idle time."""
    conn.settimeout(0.2)
    buf = b""
    idle_cutoff = time.monotonic() + _RECEIPT_CONN_IDLE_S
    while time.monotonic() < min(deadline_s, idle_cutoff):
        try:
            chunk = conn.recv(65536)
        except TimeoutError:
            continue
        except OSError:
            return
        if not chunk:
            return
        buf += chunk
        if len(buf) > _RECEIPT_MAX_BYTES:
            return
        buf = _dispatch_frames(buf, on_frame)
        idle_cutoff = time.monotonic() + _RECEIPT_CONN_IDLE_S


def _dispatch_frames(buf: bytes, on_frame: Callable[[dict], None]) -> bytes:
    """Call *on_frame* for every complete line, returning the unterminated remainder."""
    while True:
        cut = buf.find(b"\n")
        if cut < 0:
            return buf
        line, buf = buf[:cut], buf[cut + 1:]
        if not line.strip():
            continue
        try:
            frame = json.loads(line.decode("utf-8", errors="strict"))
        except (ValueError, UnicodeDecodeError):
            continue
        if isinstance(frame, dict):
            on_frame(frame)


def _receipt_matches(frame: dict, msg_id: str) -> bool:
    """The receiver names our send in ``orig_msg_id``; its own ``msg_id`` is theirs, not ours."""
    return (frame.get("type") == "control" and frame.get("action") == "peer_message_status"
            and str(frame.get("orig_msg_id") or "") == msg_id)


def _errno_token(exc: OSError) -> str:
    """A stable errno token (``EACCES``) without leaking host paths into a refusal."""
    if isinstance(exc.errno, int):
        token = errno.errorcode.get(exc.errno)
        if token:
            return token
        return str(exc.errno)
    return str(exc.errno or "unknown")
