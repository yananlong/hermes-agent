"""The Claude Code live-session peer transport: registry, socket protocol, receipts, turn route.

Everything here is a local Unix socket and a synthetic registry row — the fake receiver speaks the
same NDJSON frames Claude Code's UDS inbox does (verified against a real 2.1.328 session: the
frame schema, ``peer_message_status`` receipts and the ``origin.msg_id`` record the receiver writes
into its own transcript). No Claude Code process, no model call and no network are involved.

The turn-level tests pin the fork boundary: a LIVE session is reached through its socket and no
second ``claude --resume`` is spawned; a session with no live row still uses the sequential
transport; and a peer failure is a typed refusal, never a fallback resume that would fork the
transcript the live process owns.
"""

from __future__ import annotations

import contextlib
import json
import os
import shutil
import socket
import stat
import subprocess
import sys
import tempfile
import threading
import time
import uuid
from pathlib import Path
from types import SimpleNamespace

import pytest

from hermes_cli import claude_linked_resume as claude_resume
from hermes_cli import claude_peer_messaging as peer
from tests.waiting import wait_until

pytestmark = pytest.mark.platforms("posix")

SID = "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d"
OTHER_SID = "ffffffff-ffff-4fff-8fff-ffffffffffff"

_FAKE_CLAUDE = r'''
import json, os, sys, uuid

LOG = os.environ.get("FAKE_CLAUDE_LOG", "")
PATH = os.environ["FAKE_CLAUDE_SESSION_FILE"]
SID = os.environ["FAKE_CLAUDE_SESSION_ID"]
argv = sys.argv[1:]
prompt = argv[1] if len(argv) > 1 and argv[0] == "-p" else sys.stdin.read().strip()
if LOG:
    with open(LOG, "a", encoding="utf-8") as handle:
        handle.write(json.dumps({"argv": argv, "prompt": prompt}) + "\n")

first, second = str(uuid.uuid4()), str(uuid.uuid4())
reply = "resume: " + prompt
with open(PATH, "a", encoding="utf-8") as handle:
    handle.write(json.dumps({"type": "user", "sessionId": SID, "uuid": first,
                             "cwd": os.getcwd(),
                             "message": {"role": "user", "content": prompt}}) + "\n")
    handle.write(json.dumps({"type": "assistant", "sessionId": SID, "uuid": second,
                             "cwd": os.getcwd(),
                             "message": {"role": "assistant", "model": "claude-sonnet-4-5",
                                         "stop_reason": "end_turn",
                                         "content": [{"type": "text", "text": reply}]}}) + "\n")
print(json.dumps({"type": "system", "subtype": "init", "session_id": SID}))
print(json.dumps({"type": "assistant", "session_id": SID,
                  "message": {"role": "assistant", "model": "claude-sonnet-4-5",
                              "content": [{"type": "text", "text": reply}]}}))
print(json.dumps({"type": "result", "subtype": "success", "is_error": False, "result": reply,
                  "session_id": SID}))
sys.exit(0)
'''


class FakeReceiver:
    """A stand-in for one live Claude Code session's UDS inbox.

    ``mode`` selects what the receiving session does with a frame: answer it, hold/refuse it, or
    misbehave in the two ways the linked write path must notice (rewrite the transcript, or fork a
    second one). Records are appended exactly like the native store's JSONL.
    """

    def __init__(self, sock_dir: Path, transcript: Path, projects: Path, *,
                 mode: str = "answer"):
        self.transcript = transcript
        self.projects = projects
        self.mode = mode
        self.frames: list[dict] = []
        self.received = threading.Event()
        self.socket_path = str(sock_dir / f"inbox-{uuid.uuid4().hex[:8]}.sock")
        self._stop = threading.Event()
        self._server = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self._server.bind(self.socket_path)
        self._server.listen(4)
        self._server.settimeout(0.05)
        self._thread = threading.Thread(target=self._serve, daemon=True,
                                        name="fake-claude-inbox")
        self._thread.start()

    def _serve(self) -> None:
        while not self._stop.is_set():
            try:
                conn, _ = self._server.accept()
            except TimeoutError:
                continue
            except OSError:
                return
            with conn:
                conn.settimeout(2.0)
                frame = self._read_frame(conn)
            if frame is None:
                continue
            self.frames.append(frame)
            self.received.set()
            self._handle(frame)

    @staticmethod
    def _read_frame(conn: socket.socket) -> dict | None:
        buf = b""
        while b"\n" not in buf and len(buf) < 2 * 1024 * 1024:
            chunk = conn.recv(65536)
            if not chunk:
                break
            buf += chunk
        line = buf.split(b"\n", 1)[0]
        try:
            frame = json.loads(line.decode("utf-8"))
        except (ValueError, UnicodeDecodeError):
            return None
        return frame if isinstance(frame, dict) else None

    def _handle(self, frame: dict) -> None:
        if self.mode == "accept":
            return
        if self.mode in ("held", "denied", "refused", "dropped"):
            self._receipt(frame, self.mode, f"receipt-{self.mode}")
            return
        if self.mode == "rewrite":
            self.transcript.write_text(json.dumps({
                "type": "user", "sessionId": SID, "uuid": "rewritten",
                "cwd": str(self.projects),
                "message": {"role": "user", "content": "a different transcript"}}) + "\n")
        if self.mode == "busy":
            # The live session finishes the turn it was already running; our message is queued.
            self._append({"type": "assistant", "sessionId": SID, "uuid": str(uuid.uuid4()),
                          "cwd": str(self.projects),
                          "message": {"role": "assistant", "model": "claude-sonnet-4-5",
                                      "stop_reason": "end_turn",
                                      "content": [{"type": "text",
                                                   "text": "the PREVIOUS turn's answer"}]}})
            return
        self._append_peer_turn(frame)
        if self.mode == "fork":
            other = self.projects / "-elsewhere"
            other.mkdir(parents=True, exist_ok=True)
            (other / f"{SID}.jsonl").write_text(json.dumps({
                "type": "user", "sessionId": SID, "uuid": "fork-user",
                "cwd": "/elsewhere",
                "message": {"role": "user", "content": "forked copy"}}) + "\n")

    def _append_peer_turn(self, frame: dict) -> None:
        prompt = frame.get("message", {}).get("content", "")
        origin = {"kind": "peer", "from": frame.get("from", "unknown"),
                  "verifiedPeerPid": os.getpid(), "msg_id": frame.get("msg_id")}
        self._append({"type": "user", "sessionId": SID, "uuid": str(uuid.uuid4()),
                      "isMeta": True, "origin": origin, "cwd": str(self.projects),
                      "message": {"role": "user",
                                  "content": f"Another Claude session sent a message: {prompt}"}})
        if self.mode != "answer":
            if self.mode == "partial":
                self._append({"type": "assistant", "sessionId": SID, "uuid": str(uuid.uuid4()),
                              "cwd": str(self.projects),
                              "message": {"role": "assistant", "model": "claude-sonnet-4-5",
                                          "stop_reason": "tool_use",
                                          "content": [{"type": "text",
                                                       "text": "working on it"}]}})
            return
        self._append({"type": "assistant", "sessionId": SID, "uuid": str(uuid.uuid4()),
                      "cwd": str(self.projects),
                      "message": {"role": "assistant", "model": "claude-sonnet-4-5",
                                  "stop_reason": "tool_use",
                                  "content": [{"type": "tool_use", "id": "toolu_1",
                                               "name": "Bash", "input": {"command": "true"}}]}})
        self._append({"type": "assistant", "sessionId": SID, "uuid": str(uuid.uuid4()),
                      "cwd": str(self.projects),
                      "message": {"role": "assistant", "model": "claude-sonnet-4-5",
                                  "stop_reason": "end_turn",
                                  "content": [{"type": "text",
                                               "text": f"peer: {prompt}"}]}})

    def _append(self, record: dict) -> None:
        with self.transcript.open("a", encoding="utf-8") as handle:
            handle.write(json.dumps(record) + "\n")
            handle.flush()

    def _receipt(self, frame: dict, status: str, reason: str) -> None:
        address = str(frame.get("from") or "")
        if not address.startswith("uds:"):
            return
        client = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        try:
            client.settimeout(2.0)
            client.connect(address[4:])
            client.sendall(json.dumps({"type": "control", "action": "peer_message_status",
                                       "orig_msg_id": frame.get("msg_id"), "status": status,
                                       "reason": reason}).encode("utf-8") + b"\n")
        except OSError:
            return
        finally:
            client.close()

    def close(self) -> None:
        self._stop.set()
        self._thread.join(timeout=2.0)
        self._server.close()
        with contextlib.suppress(OSError):
            Path(self.socket_path).unlink()


@pytest.fixture
def sock_dir():
    """A short directory for AF_UNIX paths: pytest's tmp_path is often too long for sockaddr_un."""
    directory = Path(tempfile.mkdtemp(prefix="ccp-", dir="/tmp"))  # no-tmp: ok -- AF_UNIX path budget
    try:
        yield directory
    finally:
        shutil.rmtree(directory, ignore_errors=True)


@pytest.fixture
def env(tmp_path, monkeypatch, sock_dir):
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    projects = tmp_path / "claude" / "projects"
    project_dir = projects / claude_resume.project_slugs(str(workspace))[0]
    project_dir.mkdir(parents=True)
    transcript = project_dir / f"{SID}.jsonl"
    transcript.write_text(json.dumps({
        "type": "user", "sessionId": SID, "uuid": "seed", "cwd": str(workspace),
        "message": {"role": "user", "content": "earlier turn"}}) + "\n", encoding="utf-8")
    sessions = tmp_path / "claude" / "sessions"
    sessions.mkdir()
    reply_dir = sock_dir / "cc-socks"
    binary = tmp_path / "bin" / "claude"
    binary.parent.mkdir()
    binary.write_text(f"#!{sys.executable}\n{_FAKE_CLAUDE}", encoding="utf-8")
    binary.chmod(0o755)
    log = tmp_path / "fake-claude.log"
    monkeypatch.setattr(claude_resume, "resolve_claude_projects",
                        lambda profile_home=None: projects)
    monkeypatch.setattr(peer, "resolve_claude_sessions_dir",
                        lambda profile_home=None: sessions)
    monkeypatch.setattr(peer, "_reply_dir_candidates", lambda: (reply_dir,))
    monkeypatch.setenv("FAKE_CLAUDE_SESSION_FILE", str(transcript))
    monkeypatch.setenv("FAKE_CLAUDE_SESSION_ID", SID)
    monkeypatch.setenv("FAKE_CLAUDE_LOG", str(log))
    return SimpleNamespace(tmp_path=tmp_path, workspace=workspace, projects=projects,
                           transcript=transcript, sessions=sessions, reply_dir=reply_dir,
                           sock_dir=sock_dir, binary=str(binary), log=log)


def write_registry(env, socket_path: str | None, *, pid: int | None = None, session_id: str = SID,
                   proc_start: str | None = "live", sessions_dir: Path | None = None,
                   **extra) -> None:
    """Publish one ``<pid>.json`` row the way Claude Code does for a live session.

    ``socket_path=None`` omits ``messagingSocketPath`` altogether; ``""`` is the value Claude
    Code 2.1.333 normalizes an absent socket to. Both mean a LIVE session the peer route cannot
    address, not a session that is gone.
    """
    real_pid = os.getpid() if pid is None else pid
    row = {"pid": real_pid, "sessionId": session_id,
           "startedAt": int(time.time() * 1000), "status": "idle", "kind": "interactive",
           "cwd": str(env.workspace)}
    if socket_path is not None:
        row["messagingSocketPath"] = socket_path
    if proc_start == "live":
        token = peer._proc_start_token(real_pid)
        if token is not None:
            row["procStart"] = token
    elif proc_start is not None:
        row["procStart"] = proc_start
    row.update(extra)
    target = sessions_dir or env.sessions
    target.mkdir(parents=True, exist_ok=True)
    (target / f"{real_pid}.json").write_text(json.dumps(row), encoding="utf-8")


def receiver(env, *, mode: str = "answer") -> FakeReceiver:
    return FakeReceiver(env.sock_dir, env.transcript, env.projects, mode=mode)


def spawn_log(env) -> list[dict]:
    if not env.log.exists():
        return []
    return [json.loads(line) for line in env.log.read_text(encoding="utf-8").splitlines()
            if line.strip()]


def run_turn(env, prompt: str = "carry on", **kwargs):
    options = {"native_session_id": SID, "claude_bin": env.binary, "timeout": 10.0}
    options.update(kwargs)
    return claude_resume.run_linked_claude_turn(prompt=prompt, **options)


# ── registry: liveness is kernel truth, not a filename ────────────────────────────────────────


def test_a_live_session_is_found_by_its_registry_row(env):
    inbox = receiver(env, mode="accept")
    try:
        write_registry(env, inbox.socket_path)
        live = peer.live_claude_session(SID)
        assert live is not None
        assert live.pid == os.getpid() and live.session_id == SID
        assert peer.live_claude_session(OTHER_SID) is None
    finally:
        inbox.close()


def test_a_row_whose_pid_is_gone_is_not_a_live_session(env):
    proc = subprocess.Popen([sys.executable, "-c", "pass"])
    proc.wait()
    write_registry(env, str(env.tmp_path / "gone.sock"), pid=proc.pid, proc_start="1")
    assert peer.list_live_claude_sessions() == []


def test_a_recycled_pid_is_not_mistaken_for_the_session(env):
    inbox = receiver(env, mode="accept")
    try:
        write_registry(env, inbox.socket_path, proc_start="1")
        assert peer.live_claude_session(SID) is None, "a different process now owns this PID"
    finally:
        inbox.close()


def test_a_torn_registry_row_is_ignored(env):
    (env.sessions / f"{os.getpid()}.json").write_text('{"sessionId": "torn', encoding="utf-8")
    assert peer.list_live_claude_sessions() == []


# ── liveness: absent and uncertain are different answers ─────────────────────────────────────
#
# "Not in the registry" only licenses the sequential ``--resume`` when the registry was read
# completely. A row that is there but unreadable, a registry that cannot be listed, and rows
# beyond the scan window are all UNCERTAIN: resuming then can start a copy of a session a live
# Claude Code process still owns (anthropics/claude-code#97833).


@pytest.mark.parametrize("socket_value", ["", None])
def test_a_live_row_without_a_messaging_socket_is_live_not_absent(env, socket_value):
    """Claude Code 2.1.333 writes ``messagingSocketPath: ""`` for a live session.

    Both the empty string and a missing field describe a session that is OPEN but not reachable
    over the peer route. Dropping the row made the turn fall through to ``--resume``, which is
    the fork the pointer model exists to prevent.
    """
    inbox = receiver(env, mode="accept")
    try:
        write_registry(env, socket_value)
        assessment = peer.claude_session_liveness(SID)
        assert assessment.state == "live" and assessment.session is not None
        assert assessment.session.socket_path == ""
        with pytest.raises(claude_resume.LinkedClaudeError) as caught:
            run_turn(env, "carry on")
        assert caught.value.code == peer.PEER_SOCKET_MISSING
        assert spawn_log(env) == [], "a live session must never be resumed by a second CLI"
        assert env.transcript.read_text(encoding="utf-8").count("\n") == 1
    finally:
        inbox.close()


def test_a_torn_registry_row_for_a_live_process_is_uncertain_not_absent(env):
    """The torn row might BE this session's row: ignoring it and resuming could fork it."""
    (env.sessions / f"{os.getpid()}.json").write_text('{"sessionId": "0a1b2c3d-',
                                                     encoding="utf-8")
    assessment = peer.claude_session_liveness(SID)
    assert assessment.state == "uncertain" and assessment.detail
    with pytest.raises(claude_resume.LinkedClaudeError) as caught:
        run_turn(env, "carry on")
    assert caught.value.code == claude_resume.CLAUDE_LIVENESS_UNCERTAIN
    assert spawn_log(env) == [], "an unreadable registry must not license a resume"
    assert env.transcript.read_text(encoding="utf-8").count("\n") == 1


def test_an_unreadable_registry_is_uncertain_not_absent(env, monkeypatch):
    not_a_dir = env.tmp_path / "registry-file"
    not_a_dir.write_text("not a directory", encoding="utf-8")
    monkeypatch.setattr(peer, "resolve_claude_sessions_dir", lambda profile_home=None: not_a_dir)

    assessment = peer.claude_session_liveness(SID)
    assert assessment.state == "uncertain" and assessment.detail
    with pytest.raises(claude_resume.LinkedClaudeError) as caught:
        run_turn(env, "carry on")
    assert caught.value.code == claude_resume.CLAUDE_LIVENESS_UNCERTAIN
    assert spawn_log(env) == []
    assert env.transcript.read_text(encoding="utf-8").count("\n") == 1


class _ListingDir:
    """A registry directory whose listing order the test controls (a Path-shaped stub)."""

    def __init__(self, root: Path, order: list[Path]) -> None:
        self._root, self._order = root, list(order)

    def glob(self, _pattern: str):
        return iter(self._order)

    def iterdir(self):
        return iter(self._order)

    def __fspath__(self) -> str:
        return str(self._root)


def test_rows_beyond_the_registry_scan_window_are_uncertain_not_absent(env, monkeypatch):
    """Our live row exists but sits past the scan cap: that is unknown, never "not live"."""
    inbox = receiver(env, mode="accept")
    try:
        write_registry(env, inbox.socket_path)
        ours = env.sessions / f"{os.getpid()}.json"
        fillers = []
        for pid in range(1000, 1000 + peer._MAX_REGISTRY_ROWS):
            path = env.sessions / f"{pid:08d}.json"
            path.write_text(json.dumps({"sessionId": OTHER_SID,
                                        "messagingSocketPath": ""}), encoding="utf-8")
            fillers.append(path)
        listing = _ListingDir(env.sessions, [*fillers, ours])
        monkeypatch.setattr(peer, "resolve_claude_sessions_dir",
                            lambda profile_home=None: listing)

        assessment = peer.claude_session_liveness(SID)
        assert assessment.state == "uncertain" and assessment.detail
        with pytest.raises(claude_resume.LinkedClaudeError) as caught:
            run_turn(env, "carry on")
        assert caught.value.code == claude_resume.CLAUDE_LIVENESS_UNCERTAIN
        assert spawn_log(env) == []
    finally:
        inbox.close()


def test_the_sessions_dir_is_the_profiles_own_claude_config_dir(tmp_path, monkeypatch):
    from hermes_cli import foreign_linked_store

    seen: list[tuple] = []

    def resolve(env_var, default_parts, subdir, profile_home=None):
        seen.append((env_var, default_parts, subdir, profile_home))
        return tmp_path / "claude" / "sessions"

    monkeypatch.setattr(foreign_linked_store, "resolve_foreign_store", resolve)
    resolved = peer.resolve_claude_sessions_dir(profile_home=tmp_path / "profile")
    assert resolved == tmp_path / "claude" / "sessions"
    assert seen == [("CLAUDE_CONFIG_DIR", (".claude",), "sessions", tmp_path / "profile")]


# ── wire protocol and reply-socket namespace ──────────────────────────────────────────────────


def test_a_peer_send_writes_the_claude_user_frame(env):
    inbox = receiver(env, mode="accept")
    try:
        write_registry(env, inbox.socket_path)
        result = peer.send_peer_prompt(SID, "carry on", reply_wait_s=0.3)
        wait_until(lambda: inbox.frames, what="the inbox received the frame")
        frame = inbox.frames[0]
        assert frame["type"] == "user"
        assert frame["message"] == {"role": "user", "content": "carry on"}
        assert frame["priority"] == "next" and frame["msgV"] == 1
        assert frame["msg_id"] == result.msg_id
        uuid.UUID(result.msg_id)  # the id the receiver echoes in origin.msg_id is a real UUID
        address = Path(frame["from"].removeprefix("uds:"))
        assert address.parent == env.reply_dir
        assert address.name == f"{os.getpid()}.sock"
        assert result.status == "sent" and result.live.pid == os.getpid()
    finally:
        inbox.close()


def test_the_reply_socket_is_private_and_removed_after_the_window(env):
    server = peer._ReplyServer()
    path = server.open()
    try:
        assert path.parent == env.reply_dir
        assert stat.S_IMODE(path.parent.stat().st_mode) == 0o700
        assert stat.S_IMODE(path.lstat().st_mode) == 0o600
        assert stat.S_ISSOCK(path.lstat().st_mode)
    finally:
        server.close()
    assert not path.exists()


@pytest.mark.parametrize("status,code", [
    ("held", peer.PEER_HELD),
    ("refused", peer.PEER_REFUSED),
    ("denied", peer.PEER_REFUSED),
    ("dropped", peer.PEER_DROPPED),
])
def test_a_refusal_receipt_is_a_typed_error(env, status, code):
    inbox = receiver(env, mode=status)
    try:
        write_registry(env, inbox.socket_path)
        with pytest.raises(peer.ClaudePeerError) as caught:
            peer.send_peer_prompt(SID, "carry on", reply_wait_s=1.0)
        assert caught.value.code == code
        assert caught.value.receipt in (status, "refused")
    finally:
        inbox.close()


def test_a_delivered_receipt_is_not_a_refusal(env):
    inbox = receiver(env, mode="accept")
    try:
        write_registry(env, inbox.socket_path)
        inbox._handle = lambda frame: inbox._receipt(frame, "delivered", "hold lifted")
        result = peer.send_peer_prompt(SID, "carry on", reply_wait_s=1.0)
        assert result.status == "delivered"
        assert result.receipt is not None and result.receipt["status"] == "delivered"
    finally:
        inbox.close()


def test_a_missing_or_non_socket_inbox_is_refused(env):
    write_registry(env, str(env.tmp_path / "missing.sock"))
    with pytest.raises(peer.ClaudePeerError) as caught:
        peer.send_peer_prompt(SID, "carry on")
    assert caught.value.code == peer.PEER_SOCKET_MISSING

    planted = env.tmp_path / "planted.sock"
    planted.write_text("not a socket", encoding="utf-8")
    write_registry(env, str(planted))
    with pytest.raises(peer.ClaudePeerError) as caught:
        peer.send_peer_prompt(SID, "carry on")
    assert caught.value.code == peer.PEER_SOCKET_MISSING


def test_a_symlink_at_the_inbox_path_is_not_followed(env):
    inbox = receiver(env, mode="accept")
    try:
        link = env.sock_dir / "inbox-link.sock"
        link.symlink_to(inbox.socket_path)
        write_registry(env, str(link))
        with pytest.raises(peer.ClaudePeerError) as caught:
            peer.send_peer_prompt(SID, "carry on")
        assert caught.value.code == peer.PEER_SOCKET_MISSING
        assert inbox.frames == []
    finally:
        inbox.close()


def test_a_symlinked_reply_directory_is_refused(env):
    real = env.sock_dir / "real-reply-dir"
    real.mkdir(mode=0o700)
    link = env.sock_dir / "reply-link"
    link.symlink_to(real)
    assert peer._prepare_reply_dir(link, os.getuid()) is False


def test_a_session_with_no_live_row_is_refused_before_any_socket_work(env):
    with pytest.raises(peer.ClaudePeerError) as caught:
        peer.send_peer_prompt(SID, "carry on")
    assert caught.value.code == peer.PEER_NOT_LIVE
    assert not env.reply_dir.exists(), "no reply socket is bound for a session that is not live"


def test_an_oversize_prompt_is_refused_before_binding_a_reply_socket(env):
    inbox = receiver(env, mode="accept")
    try:
        write_registry(env, inbox.socket_path)
        with pytest.raises(peer.ClaudePeerError) as caught:
            peer.send_peer_prompt(SID, "x" * peer._MAX_FRAME_BYTES)
        assert caught.value.code == peer.PEER_SEND_FAILED
        assert inbox.frames == [] and not env.reply_dir.exists()
    finally:
        inbox.close()


def test_a_cancelled_send_writes_nothing(env):
    inbox = receiver(env, mode="accept")
    try:
        write_registry(env, inbox.socket_path)
        cancelled = threading.Event()
        cancelled.set()
        with pytest.raises(peer.ClaudePeerError) as caught:
            peer.send_peer_prompt(SID, "carry on", cancel_event=cancelled)
        assert caught.value.code == peer.PEER_CANCELLED
        assert inbox.frames == []
    finally:
        inbox.close()


def test_stale_reply_sockets_are_swept_but_live_and_foreign_files_are_kept(env):
    directory = env.sock_dir / "sweep"
    directory.mkdir(mode=0o700)
    dead = subprocess.Popen([sys.executable, "-c", "pass"])
    dead.wait()
    stale = directory / f"{dead.pid}.sock"
    stale_server = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    stale_server.bind(str(stale))
    stale_server.close()  # the file remains, exactly like a crashed sender's
    keep = directory / "notes.txt"
    keep.write_text("not ours", encoding="utf-8")
    live = directory / f"{os.getpid()}.sock"
    live_server = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    live_server.bind(str(live))
    try:
        peer._sweep_stale_reply_sockets(directory, os.getuid())
        assert not stale.exists()
        assert live.exists() and keep.exists()
    finally:
        live_server.close()
        with contextlib.suppress(OSError):
            live.unlink()


# ── the turn route: peer for a live session, resume only when it is not live ──────────────────


def test_a_live_session_takes_the_peer_socket_and_spawns_no_claude(env):
    inbox = receiver(env, mode="answer")
    try:
        write_registry(env, inbox.socket_path)
        turn = run_turn(env, "carry on")
        assert turn.transport == "peer" and turn.delivery == "complete"
        assert turn.argv == (), "a peer turn must not pretend it spawned a CLI"
        assert spawn_log(env) == [], "no second claude process may run against a live session"
        assert [row["role"] for row in turn.rows] == ["assistant", "assistant"]
        assert turn.rows[-1]["content"] == "peer: carry on"
        assert turn.final_text == "peer: carry on"
        assert turn.bytes_appended > 0
        assert len(list(env.projects.glob("*/*.jsonl"))) == 1
        assert [frame["message"]["content"] for frame in inbox.frames] == ["carry on"]
    finally:
        inbox.close()


def test_an_accepted_but_never_recorded_send_is_unconfirmed_not_queued(env):
    """A socket write is not a receipt: a receiver that accepts and drops wrote nothing.

    The old ``queued`` label claimed the live session had the prompt and would answer it. With
    no ``origin.msg_id`` record in the native transcript there is no proof of anything beyond
    the frame reaching the receiver's socket, so the truthful state is ``unconfirmed`` — a
    receiver that accepts and then drops (or crashes) must not look like a delivery.
    """
    inbox = receiver(env, mode="accept")
    try:
        write_registry(env, inbox.socket_path)
        turn = run_turn(env, "carry on", timeout=0.4)
        assert turn.transport == "peer" and turn.delivery == "unconfirmed"
        assert turn.rows == [] and turn.final_text == ""
        assert [frame["message"]["content"] for frame in inbox.frames] == ["carry on"]
        assert env.transcript.read_text(encoding="utf-8").count("\n") == 1, \
            "the dropped prompt left no native record"
    finally:
        inbox.close()


def test_a_recorded_but_unanswered_send_is_a_confirmed_queue(env):
    """The native record carrying OUR ``msg_id`` is the protocol's delivery proof."""
    inbox = receiver(env, mode="started")
    try:
        write_registry(env, inbox.socket_path)
        turn = run_turn(env, "carry on", timeout=0.4)
        assert turn.transport == "peer" and turn.delivery == "queued"
        assert turn.rows == [] and turn.final_text == ""
        assert env.transcript.read_text(encoding="utf-8").count("\n") == 2, \
            "the receiver recorded the prompt before answering"
    finally:
        inbox.close()


def test_a_linked_row_uses_the_peer_transport_when_its_native_session_is_live(env, tmp_path):
    """The pointer row decides the native id; liveness then decides the transport."""
    from persistence_assembly import open_persistence, profile_scope
    from tests.fixtures.storage_seed import seed_session

    db = open_persistence(profile_scope(home=tmp_path))
    inbox = receiver(env, mode="answer")
    try:
        seed_session(db, "linked-peer", "desktop", cwd=str(env.workspace),
                     model_config={"claude_linked_thread": True, "claude_session_id": SID,
                                   "api_mode": "claude_linked_readonly"})
        write_registry(env, inbox.socket_path)
        turn = claude_resume.run_linked_claude_turn(
            prompt="carry on", store=db, session_id="linked-peer",
            claude_bin=env.binary, timeout=10.0)
        assert turn.transport == "peer" and turn.delivery == "complete"
        assert turn.native_session_id == SID and turn.cwd == str(env.workspace)
        assert turn.final_text == "peer: carry on"
        assert spawn_log(env) == []
    finally:
        inbox.close()
        db.close()


def test_a_started_but_unfinished_turn_reports_its_partial_text(env):
    inbox = receiver(env, mode="partial")
    try:
        write_registry(env, inbox.socket_path)
        turn = run_turn(env, "carry on", timeout=1.0)
        assert turn.delivery == "streaming"
        assert turn.rows[-1]["content"] == "working on it"
        assert turn.final_text == "working on it"
    finally:
        inbox.close()


def test_a_routed_profile_send_reads_that_profiles_registry(env, monkeypatch):
    """The profile that resolved the target must be the profile the peer send reads."""
    profile = env.tmp_path / "profile"
    profile.mkdir()
    routed_sessions = profile / "claude" / "sessions"
    inbox = receiver(env, mode="answer")
    try:
        write_registry(env, inbox.socket_path, sessions_dir=routed_sessions)
        monkeypatch.setattr(
            peer, "resolve_claude_sessions_dir",
            lambda profile_home=None: routed_sessions if profile_home == profile else env.sessions)
        turn = run_turn(env, "carry on", profile_home=profile)
        assert turn.transport == "peer" and turn.delivery == "complete"
        assert spawn_log(env) == []
    finally:
        inbox.close()


def test_a_busy_session_finishing_its_own_turn_is_not_mistaken_for_our_answer(env):
    """The live transcript can grow with the PREVIOUS turn while our message is still unproven.

    No record carries our ``msg_id`` yet, so the growth is not our delivery and the state is
    ``unconfirmed``: the message may still sit in the receiver's queue, or it may have been
    dropped. Neither reading is a delivered answer, and calling it one would hide a lost prompt.
    """
    inbox = receiver(env, mode="busy")
    try:
        write_registry(env, inbox.socket_path)
        turn = run_turn(env, "carry on", timeout=1.0)
        assert turn.delivery == "unconfirmed"
        assert turn.rows == [] and turn.final_text == ""
        assert [frame["message"]["content"] for frame in inbox.frames] == ["carry on"]
    finally:
        inbox.close()


def test_a_peer_failure_never_falls_back_to_resume_against_the_live_session(env):
    write_registry(env, str(env.tmp_path / "closed.sock"))
    with pytest.raises(claude_resume.LinkedClaudeError) as caught:
        run_turn(env, "carry on")
    assert caught.value.code == peer.PEER_SOCKET_MISSING
    assert spawn_log(env) == [], "a live session must never be resumed by a second CLI"
    assert env.transcript.read_text(encoding="utf-8").count("\n") == 1


def test_a_session_with_no_live_row_uses_the_sequential_resume_transport(env):
    turn = run_turn(env, "carry on")
    assert turn.transport == "resume" and turn.delivery == "complete"
    assert len(spawn_log(env)) == 1
    assert turn.final_text == "resume: carry on"


def test_the_peer_turn_still_respects_the_cross_process_thread_lock(env):
    inbox = receiver(env, mode="accept")
    try:
        write_registry(env, inbox.socket_path)
        with claude_resume.native_thread_lock(SID):
            with pytest.raises(claude_resume.LinkedClaudeError) as caught:
                run_turn(env, "carry on")
        assert caught.value.code == claude_resume.CLAUDE_LINKED_BUSY
        assert inbox.frames == [] and spawn_log(env) == []
    finally:
        inbox.close()


def test_a_live_writer_that_rewrites_the_transcript_is_a_writer_conflict(env):
    inbox = receiver(env, mode="rewrite")
    try:
        write_registry(env, inbox.socket_path)
        with pytest.raises(claude_resume.LinkedClaudeError) as caught:
            run_turn(env, "carry on", timeout=1.0)
        assert caught.value.code == claude_resume.CLAUDE_WRITER_CONFLICT
    finally:
        inbox.close()


def test_a_live_writer_that_creates_a_second_transcript_is_a_fork(env):
    inbox = receiver(env, mode="fork")
    try:
        write_registry(env, inbox.socket_path)
        with pytest.raises(claude_resume.LinkedClaudeError) as caught:
            run_turn(env, "carry on", timeout=2.0)
        assert caught.value.code == claude_resume.CLAUDE_FORK_DETECTED
        assert SID in caught.value.detail
    finally:
        inbox.close()
