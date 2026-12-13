"""BYOT (bring your own terminal) tests: /api/byot/host registration, the
/api/byot/sessions listing, and /api/pty?byot=<id> proxying."""

import asyncio
import json
import time

import pytest
from starlette.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

from hermes_cli import web_server
import hermes_cli.web_server_chat as _web_server_chat
from hermes_cli.web_routers import byot as _byot
from tests.waiting import async_wait_until


@pytest.fixture
def byot_harness(monkeypatch):
    monkeypatch.setattr(
        _web_server_chat, "_ws_auth_reason", lambda ws, **_kwargs: (None, "test")
    )
    monkeypatch.setattr(_web_server_chat, "_ws_host_origin_reason", lambda ws: None)
    monkeypatch.setattr(_web_server_chat, "_ws_client_reason", lambda ws: None)

    yield

    _byot.BYOT_REGISTRY._hosts.clear()


def _authed_client() -> TestClient:
    client = TestClient(web_server.app)
    client.headers[web_server._SESSION_HEADER_NAME] = web_server._SESSION_TOKEN
    return client


def _connect_host(client, name="iterm-zsh", **meta):
    hello = {
        "type": "hello",
        "name": name,
        "shell": "/bin/zsh",
        "cwd": "/tmp",
        "pid": 4242,
        "cols": 120,
        "rows": 40,
        **meta,
    }
    ws = client.websocket_connect("/api/byot/host")
    ws.__enter__()
    ws.send_text(json.dumps(hello))
    registered = json.loads(ws.receive_text())
    assert registered["type"] == "registered"
    return ws, registered["id"]


def test_byot_host_registers_and_lists(byot_harness):
    client = _authed_client()
    ws, byot_id = _connect_host(client)
    try:
        resp = client.get("/api/byot/sessions")
        assert resp.status_code == 200
        sessions = resp.json()["sessions"]
        assert len(sessions) == 1
        assert sessions[0]["id"] == byot_id
        assert sessions[0]["name"] == "iterm-zsh"
        assert sessions[0]["shell"] == "/bin/zsh"
    finally:
        ws.__exit__(None, None, None)
    # After the host socket closes, it is no longer listed.
    assert client.get("/api/byot/sessions").json()["sessions"] == []


def test_byot_viewer_proxies_bytes_both_ways(byot_harness):
    client = TestClient(web_server.app)
    host, byot_id = _connect_host(client)
    try:
        with client.websocket_connect(f"/api/pty?byot={byot_id}") as viewer:
            # The viewer first gets the byot control frame naming the terminal.
            control = json.loads(viewer.receive_text())
            assert control["type"] == "byot"
            assert control["id"] == byot_id
            # Host output is broadcast to the viewer.
            host.send_bytes(b"hello from zsh\r\n")
            assert viewer.receive_bytes() == b"hello from zsh\r\n"
            # Attaching asks the host to repaint before any viewer input is forwarded.
            assert json.loads(host.receive_text()) == {"type": "redraw"}
            # Viewer keystrokes reach the host.
            viewer.send_bytes(b"ls\r")
            assert host.receive_bytes() == b"ls\r"
            # A resize escape becomes a JSON control frame, not raw bytes.
            viewer.send_text("\x1b[RESIZE:100;30]")
            control = json.loads(host.receive_text())
            assert control == {"type": "resize", "cols": 100, "rows": 30}
    finally:
        host.__exit__(None, None, None)


def test_byot_unknown_id_closes_1011(byot_harness):
    client = TestClient(web_server.app)
    with client.websocket_connect("/api/pty?byot=nope") as viewer:
        text = viewer.receive_text()
        assert "not connected" in text
        with pytest.raises(WebSocketDisconnect) as exc_info:
            viewer.receive_text()
    assert exc_info.value.code == 1011


def test_byot_host_disconnect_closes_viewer_4410(byot_harness):
    client = TestClient(web_server.app)
    host, byot_id = _connect_host(client)
    viewer = client.websocket_connect(f"/api/pty?byot={byot_id}")
    viewer.__enter__()
    viewer.receive_text()  # byot control frame
    host.__exit__(None, None, None)  # external terminal went away
    with pytest.raises(WebSocketDisconnect) as exc_info:
        viewer.receive_bytes()
    assert exc_info.value.code == 4410
    viewer.__exit__(None, None, None)


def test_byot_host_requires_hello_first(byot_harness):
    client = TestClient(web_server.app)
    with client.websocket_connect("/api/byot/host") as ws:
        ws.send_text("not json")
        with pytest.raises(WebSocketDisconnect) as exc_info:
            ws.receive_text()
    assert exc_info.value.code == 4400


def test_byot_requires_credentials_and_detaching_viewer_preserves_host(monkeypatch):
    from urllib.parse import urlencode

    monkeypatch.setattr(web_server.app.state, "ui_surface", "dashboard", raising=False)
    monkeypatch.setattr(web_server.app.state, "auth_required", False, raising=False)
    monkeypatch.setattr(web_server.app.state, "bound_host", "127.0.0.1", raising=False)
    monkeypatch.setattr(web_server, "_SESSION_TOKEN", "secret+&token")
    client = TestClient(web_server.app, base_url="http://127.0.0.1", client=("127.0.0.1", 12345))
    client.headers["host"] = "127.0.0.1"
    assert client.get("/api/byot/sessions").status_code == 401
    for endpoint in ("/api/byot/host", "/api/pty?byot=bogus"):
        with pytest.raises(WebSocketDisconnect) as failure:
            with client.websocket_connect(endpoint):
                pass
        assert failure.value.code == 4401
    auth = urlencode({"token": web_server._SESSION_TOKEN})
    with client.websocket_connect(f"/api/byot/host?{auth}") as host:
        host.send_json({"type": "hello", "id": "client-chosen", "name": "zsh"})
        byot_id = host.receive_json()["id"]
        assert byot_id != "client-chosen"
        with client.websocket_connect(f"/api/pty?byot={byot_id}&{auth}") as viewer:
            viewer.receive_json()
            assert json.loads(host.receive_text()) == {"type": "redraw"}
            viewer.send_bytes(b"\x03")
            assert host.receive_bytes() == b"\x03"
        # Closing a viewer does not disconnect the host or prevent another attachment.
        headers = {web_server._SESSION_HEADER_NAME: web_server._SESSION_TOKEN}
        assert client.get("/api/byot/sessions", headers=headers).json()["sessions"][0]["id"] == byot_id
        with client.websocket_connect(f"/api/pty?byot={byot_id}&{auth}") as viewer:
            assert viewer.receive_json()["id"] == byot_id
            host.send_bytes(b"still running")
            assert viewer.receive_bytes() == b"still running"


@pytest.fixture
def byot_real_auth(monkeypatch):
    """Real loopback token gate (no monkeypatched auth): what a browser/API client hits."""
    from urllib.parse import urlencode

    monkeypatch.setattr(web_server.app.state, "ui_surface", "dashboard", raising=False)
    monkeypatch.setattr(web_server.app.state, "auth_required", False, raising=False)
    monkeypatch.setattr(web_server.app.state, "bound_host", "127.0.0.1", raising=False)
    monkeypatch.setattr(web_server, "_SESSION_TOKEN", "isolated-test-token")
    client = TestClient(web_server.app, base_url="http://127.0.0.1", client=("127.0.0.1", 12345))
    client.headers["host"] = "127.0.0.1"
    yield client, urlencode({"token": web_server._SESSION_TOKEN})
    _byot.BYOT_REGISTRY._hosts.clear()


def _connect_real_host(client, auth, name="iterm-zsh"):
    ws = client.websocket_connect(f"/api/byot/host?{auth}")
    ws.__enter__()
    ws.send_text(json.dumps({"type": "hello", "name": name, "cols": 120, "rows": 40}))
    registered = json.loads(ws.receive_text())
    assert registered["type"] == "registered"
    return ws, registered["id"]


def test_byot_late_viewer_replays_output_sent_before_it_attached(byot_real_auth):
    """A viewer that attaches later (or reconnects) must see the screen the host already had.

    Without a retained buffer the new socket only saw future bytes, so the prompt and any
    full-screen state were blank until the terminal happened to repaint.
    """
    client, auth = byot_real_auth
    host, byot_id = _connect_real_host(client, auth)
    try:
        host.send_bytes(b"prompt$ ")
        with client.websocket_connect(f"/api/pty?byot={byot_id}&{auth}") as viewer:
            control = json.loads(viewer.receive_text())
            assert control["type"] == "byot" and control["id"] == byot_id
            # Live output after the attach follows its replay, not instead of it.
            host.send_bytes(b"after attach\r\n")
            assert viewer.receive_bytes() == b"prompt$ "
            assert viewer.receive_bytes() == b"after attach\r\n"
    finally:
        host.__exit__(None, None, None)


def test_byot_reconnecting_viewer_gets_the_backlog_then_live_bytes(byot_real_auth):
    client, auth = byot_real_auth
    host, byot_id = _connect_real_host(client, auth)
    try:
        with client.websocket_connect(f"/api/pty?byot={byot_id}&{auth}") as first:
            first.receive_json()
            host.send_bytes(b"one")
            assert first.receive_bytes() == b"one"
            host.send_bytes(b"two")
            assert first.receive_bytes() == b"two"
        # The first socket is gone; output still accumulates for the next attachment.
        host.send_bytes(b"three")
        with client.websocket_connect(f"/api/pty?byot={byot_id}&{auth}") as second:
            second.receive_json()
            host.send_bytes(b"four")
            assert second.receive_bytes() == b"onetwothree"
            assert second.receive_bytes() == b"four"
    finally:
        host.__exit__(None, None, None)


def test_byot_replay_is_bounded_and_keeps_the_newest_bytes(byot_real_auth):
    client, auth = byot_real_auth
    host, byot_id = _connect_real_host(client, auth)
    try:
        host.send_bytes(b"old" * (_byot.BYOT_REPLAY_BYTES // 3 + 100))
        host.send_bytes(b"NEWEST-MARKER")
        with client.websocket_connect(f"/api/pty?byot={byot_id}&{auth}") as viewer:
            viewer.receive_json()
            host.send_bytes(b"LIVE")
            replay = viewer.receive_bytes()
            assert len(replay) <= _byot.BYOT_REPLAY_BYTES
            assert replay.endswith(b"NEWEST-MARKER")
    finally:
        host.__exit__(None, None, None)


def test_byot_replay_starts_after_a_truncated_escape_sequence():
    """A ring snapshot can start inside an SGR sequence; its tail must not paint as text."""
    from hermes_cli.web_routers.byot import _replayable_tail

    assert _replayable_tail(b"1mRED\x1b[0m plain", truncated=True) == b"\x1b[0m plain"
    assert _replayable_tail(b"\x1b[31mred", truncated=True) == b"\x1b[31mred"
    # No boundary within the first bytes: send it unchanged rather than dropping the screen.
    assert _replayable_tail(b"plain text", truncated=True) == b"plain text"
    # A snapshot from a never-truncated buffer is a clean stream start.
    assert _replayable_tail(b"1m-not-an-escape", truncated=False) == b"1m-not-an-escape"


def test_byot_attach_asks_the_host_to_redraw(byot_real_auth):
    """Replaying bytes cannot reconstruct a full-screen app; the host is asked to repaint."""
    client, auth = byot_real_auth
    host, byot_id = _connect_real_host(client, auth)
    try:
        with client.websocket_connect(f"/api/pty?byot={byot_id}&{auth}") as viewer:
            viewer.receive_json()
            viewer.send_bytes(b"k")
            frames = [host.receive()]
            # The keystroke is the last frame the server forwards to the host; anything the
            # attach queued before it is in the same stream.
            while frames[-1].get("bytes") != b"k" and len(frames) < 5:
                frames.append(host.receive())
            controls = [json.loads(frame["text"]) for frame in frames if frame.get("text")]
            assert {"type": "redraw"} in controls
    finally:
        host.__exit__(None, None, None)


# --- one stalled viewer must not stall the host or the other viewers ---------

class _FakeSocket:
    """The slice of Starlette's ``WebSocket`` that the registry uses, with send control.

    ``block_after`` freezes ``send_bytes`` once that many binary frames have been
    accepted, which is what a browser that stopped reading looks like from the
    server: the next send never returns.
    """

    def __init__(self, *, block_after: int | None = None) -> None:
        self.texts: list[str] = []
        self.blobs: list[bytes] = []
        self.closed: tuple[int | None, str] | None = None
        self._block_after = block_after
        self._gate = asyncio.Event()

    async def send_text(self, text: str) -> None:
        self.texts.append(text)

    async def send_bytes(self, data: bytes) -> None:
        if self._block_after is not None and len(self.blobs) >= self._block_after:
            await self._gate.wait()
        self.blobs.append(bytes(data))

    async def close(self, code: int | None = None, reason: str | None = None) -> None:
        self.closed = (code, reason or "")


def _byot_host(meta: dict | None = None) -> "_byot.ByotHost":
    return _byot.ByotHost(_FakeSocket(), {"name": "zsh", "cols": 80, "rows": 24, **(meta or {})})


def test_byot_attach_with_a_replay_does_not_wait_on_a_viewer_that_stopped_reading():
    """The replay used to be sent while holding the host's lock, so one browser
    that stopped reading froze the host's output for every viewer."""

    async def scenario():
        host = _byot_host()
        await _byot.BYOT_REGISTRY.broadcast(host, b"history that must be replayed")
        stalled = _FakeSocket(block_after=0)          # the replay itself never lands
        started = time.monotonic()
        await asyncio.wait_for(_byot.BYOT_REGISTRY.attach(host, stalled), timeout=1.0)
        assert time.monotonic() - started < 1.0
        await async_wait_until(
            lambda: stalled.texts, timeout=2, what="the control frame reached the viewer"
        )
        assert list(host.viewers) == [stalled]
        return stalled.texts[0]

    control = json.loads(asyncio.run(scenario()))
    assert control["type"] == "byot"


def test_byot_broadcast_does_not_wait_on_a_viewer_that_stopped_reading():
    """A silent viewer used to be awaited inline in the host's read loop, so live
    output stopped for everybody the moment its socket buffer filled."""

    async def scenario():
        host = _byot_host()
        await _byot.BYOT_REGISTRY.broadcast(host, b"old")
        stalled = _FakeSocket(block_after=1)          # takes the replay, then freezes
        live = _FakeSocket()
        await _byot.BYOT_REGISTRY.attach(host, stalled)
        await _byot.BYOT_REGISTRY.attach(host, live)
        started = time.monotonic()
        await asyncio.wait_for(_byot.BYOT_REGISTRY.broadcast(host, b"live bytes"), timeout=1.0)
        assert time.monotonic() - started < 1.0
        await async_wait_until(
            lambda: live.blobs == [b"old", b"live bytes"], timeout=2,
            what="the reading viewer got the live bytes",
        )
        assert stalled.blobs == [b"old"]

    asyncio.run(scenario())


def test_byot_viewer_that_stops_reading_is_dropped_with_1001(monkeypatch):
    """Dropped, not queued forever: 1001 is what the Chat tab redials on."""
    monkeypatch.setattr(_byot, "_VIEWER_SEND_TIMEOUT_SECONDS", 0.05, raising=False)
    monkeypatch.setattr(_byot, "_STALL_CHECK_SECONDS", 0.02, raising=False)

    async def scenario():
        host = _byot_host()
        # No watchdog exists before this fix, so nothing drops the silent viewer.
        start = getattr(_byot.BYOT_REGISTRY, "start_watchdog", None)
        if start is not None:
            start(host)
        try:
            stalled = _FakeSocket(block_after=1)
            live = _FakeSocket()
            await _byot.BYOT_REGISTRY.broadcast(host, b"old")
            await _byot.BYOT_REGISTRY.attach(host, stalled)
            await _byot.BYOT_REGISTRY.attach(host, live)
            try:
                await asyncio.wait_for(_byot.BYOT_REGISTRY.broadcast(host, b"new"), timeout=1.0)
            except TimeoutError:
                pass  # before the fix the host's own path waited on the silent viewer
            for _ in range(100):
                if stalled.closed is not None:
                    break
                await asyncio.sleep(0.02)
            assert stalled.closed == (1001, "Terminal viewer stopped reading; reconnect")
            assert list(host.viewers) == [live]
            assert live.closed is None
        finally:
            host.gone = True
            watchdog = getattr(host, "watchdog", None)
            if watchdog is not None:
                watchdog.cancel()
                host.watchdog = None
        # asyncio.run cancels the sender tasks still parked on the silent socket.

    asyncio.run(scenario())


def test_byot_attach_replays_first_then_continues_live_exactly_once():
    """The replay and the live stream share one queue, so the seam has no gap and
    no duplicated chunk."""

    async def scenario():
        host = _byot_host()
        await _byot.BYOT_REGISTRY.broadcast(host, b"one")
        await _byot.BYOT_REGISTRY.broadcast(host, b"two")
        viewer = _FakeSocket()
        await _byot.BYOT_REGISTRY.attach(host, viewer)
        await _byot.BYOT_REGISTRY.broadcast(host, b"three")
        await async_wait_until(
            lambda: viewer.blobs == [b"onetwo", b"three"], timeout=2,
            what="the replay and the live chunk in order",
        )
        assert json.loads(viewer.texts[0])["type"] == "byot"
        assert viewer.blobs == [b"onetwo", b"three"]

    asyncio.run(scenario())


# --- one PTY, several viewers: the size follows the viewers that are left -----

def _wait_for_viewers(byot_id: str, count: int, timeout: float = 5.0) -> None:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        host = _byot.BYOT_REGISTRY._hosts.get(byot_id)
        if host is not None and len(host.viewers) == count:
            return
        time.sleep(0.01)
    raise AssertionError(f"viewer count did not settle at {count}")


def _host_controls_until(host, marker: bytes, limit: int = 10) -> list[dict]:
    frames = [host.receive()]
    while frames[-1].get("bytes") != marker and len(frames) < limit:
        frames.append(host.receive())
    assert frames[-1].get("bytes") == marker, "the viewer's input never reached the host"
    return [json.loads(frame["text"]) for frame in frames if frame.get("text")]


def test_byot_pty_size_returns_to_the_remaining_viewer_then_to_the_host(byot_real_auth):
    """Two viewers share one PTY. The last RESIZE wins while both are attached, but
    when that viewer leaves the size must go back to the remaining viewer's, and to
    the host terminal's own size when none is left."""
    client, auth = byot_real_auth
    host, byot_id = _connect_real_host(client, auth)          # host terminal is 120x40
    try:
        first = client.websocket_connect(f"/api/pty?byot={byot_id}&{auth}")
        first.__enter__()
        first.receive_json()
        first.send_text("\x1b[RESIZE:100;30]")
        first.send_bytes(b"a")
        assert {"type": "resize", "cols": 100, "rows": 30} in _host_controls_until(host, b"a")

        second = client.websocket_connect(f"/api/pty?byot={byot_id}&{auth}")
        second.__enter__()
        second.receive_json()
        second.send_text("\x1b[RESIZE:160;40]")
        second.send_bytes(b"b")
        assert {"type": "resize", "cols": 160, "rows": 40} in _host_controls_until(host, b"b")

        second.__exit__(None, None, None)
        _wait_for_viewers(byot_id, 1)
        first.send_bytes(b"c")
        assert {"type": "resize", "cols": 100, "rows": 30} in _host_controls_until(host, b"c")

        first.__exit__(None, None, None)
        _wait_for_viewers(byot_id, 0)
        # A new viewer's traffic is the marker that lets this read finish; the
        # restore to the host's own 120x40 is already queued before it.
        third = client.websocket_connect(f"/api/pty?byot={byot_id}&{auth}")
        third.__enter__()
        third.receive_json()
        third.send_bytes(b"d")
        controls = _host_controls_until(host, b"d")
        assert {"type": "resize", "cols": 120, "rows": 40} in controls
        assert {"type": "redraw"} in controls
        third.__exit__(None, None, None)
    finally:
        host.__exit__(None, None, None)


def test_byot_a_host_resize_is_not_undone_when_a_viewer_leaves(byot_real_auth):
    """The host terminal's own SIGWINCH wins over the hello size: a viewer leaving
    after the user resized their iTerm must not put the PTY back to 120x40."""
    client, auth = byot_real_auth
    host, byot_id = _connect_real_host(client, auth)
    try:
        host.send_text(json.dumps({"type": "resize", "cols": 90, "rows": 25}))
        viewer = client.websocket_connect(f"/api/pty?byot={byot_id}&{auth}")
        viewer.__enter__()
        viewer.receive_json()
        viewer.send_text("\x1b[RESIZE:100;30]")
        viewer.send_bytes(b"a")
        assert {"type": "resize", "cols": 100, "rows": 30} in _host_controls_until(host, b"a")

        viewer.__exit__(None, None, None)
        _wait_for_viewers(byot_id, 0)
        with client.websocket_connect(f"/api/pty?byot={byot_id}&{auth}") as next_viewer:
            next_viewer.receive_json()
            next_viewer.send_bytes(b"b")
            controls = _host_controls_until(host, b"b")
        assert {"type": "resize", "cols": 90, "rows": 25} in controls
    finally:
        host.__exit__(None, None, None)
