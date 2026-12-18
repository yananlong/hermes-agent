"""BYOT (bring your own terminal) routes.

An external terminal (e.g. iTerm on macOS running zsh) runs ``hermes byot``,
which opens the ``/api/byot/host`` WebSocket and streams its local PTY bytes.
The dashboard lists live external terminals at ``GET /api/byot/sessions``; the
Chat tab attaches to one through the ordinary ``/api/pty?byot=<id>`` socket,
which proxies the browser stream to the registered host instead of spawning
the embedded ``hermes --tui`` PTY (see ``web_routers/chat_ws.pty_ws``).

Wire protocol (same conventions as ``/api/pty``). Supported hosts are the
bundled ``hermes byot`` bridge and any stdio bridge that speaks exactly this:

* host -> server: first text frame is a JSON ``{"type": "hello", "name",
  "shell", "cwd", "pid", "cols", "rows"}`` registration; the server answers
  ``{"type": "registered", "id": <server-chosen id>}``. Afterwards binary (or
  UTF-8 text) frames are terminal output and are broadcast to every attached
  viewer. A text frame that parses as a JSON object with ``"type"`` is a
  control frame and is NOT forwarded to viewers: ``resize`` reports the host
  terminal's own size (it sent SIGWINCH), anything else is ignored.
* server -> host: binary/text frames are keystrokes from viewers. A JSON
  ``{"type": "resize", "cols", "rows"}`` text frame asks the host to resize
  its local PTY (a stdio bridge may ignore it), and ``{"type": "redraw"}``
  asks it to repaint the current screen. A host that does not know a control
  type ignores it. The bundled bridge answers ``redraw`` by nudging its PTY
  window size: the kernel then delivers SIGWINCH and a full-screen program
  repaints at the real size. It has no terminal emulator, so it cannot answer
  with a screen snapshot.
* viewer -> server (``/api/pty?byot=<id>``): raw input bytes, plus the usual
  ``\\x1b[RESIZE:<cols>;<rows>]`` escape which the server converts to a
  ``resize`` control frame for the host. Output from the host is forwarded
  verbatim as binary frames.

A viewer that attaches after the host has already painted something is sent the
most recent ``BYOT_REPLAY_BYTES`` of output before live bytes, because the host
socket outlives any one viewer and a reconnect must not start on a blank screen.
The replay is bytes, not screen state: a truncated snapshot can start inside an
escape sequence (it is trimmed to a boundary), and a full-screen program that
renders differentially (only changed cells) cannot be rebuilt from its tail. The
``redraw`` control is what restores such a screen, so a program or bridge that
ignores it shows an incomplete screen until it next repaints.

Several viewers may watch one terminal. The PTY has one window size, so the
most recent ``RESIZE`` wins; when that viewer leaves, the size is handed back to
the most recent remaining viewer, and to the host's own size when none is left.
A viewer that stops reading is dropped with close code 1001 (a viewer that had
already stopped reading may only observe its connection ending; the Chat tab
redials on either) instead of stalling the host or the other viewers: each
viewer has a bounded queue drained by its own sender task.
"""

from __future__ import annotations

import asyncio
import builtins
import itertools
import json
import logging
import os
import re
import time
import uuid
from typing import Any, Optional

from fastapi import APIRouter, Request, WebSocket, WebSocketDisconnect

from hermes_cli.pty_session import RingBuffer, WS_CLOSE_VIEWER_STALLED
from hermes_cli.web_deps import late
from hermes_cli.web_server_chat import _RESIZE_RE, _ws_close_reason, _ws_gate

_log = logging.getLogger("hermes_cli.web_server")
router = APIRouter()

# Late-bound so a test's monkeypatch on the owning module wins at call time.
_require_token = late("_require_token")

# Close code a viewer sees when the external terminal disconnects — same
# "process exited" code the keep-alive PTY path uses, so the Chat tab renders
# its "session ended" overlay.
BYOT_CLOSE_HOST_GONE = 4410

# Recent output retained for a viewer that attaches (or reconnects) later. A
# shell prompt and the last few screens fit easily; anything older is dropped,
# and full-screen state is restored by the redraw request, not by replaying an
# arbitrarily long history.
BYOT_REPLAY_BYTES = 256 * 1024
# One frame may wait on a viewer this long before the viewer counts as stalled.
# A replay is one frame of up to BYOT_REPLAY_BYTES, so it also gets the time to
# cross a slow link (about 256 kbit/s; 8 s for 256 KiB).
_VIEWER_SEND_TIMEOUT_SECONDS = 5.0
_VIEWER_BYTES_PER_SECOND = 32 * 1024
# How often the stall watchdog looks at each viewer.
_STALL_CHECK_SECONDS = 1.0
# Frames queued for one viewer before it is too far behind to catch up: the live
# stream keeps moving, and a viewer that cannot take 4 MiB is dropped (1001) and
# reattaches with a fresh replay instead of holding the host or other viewers.
BYOT_VIEWER_QUEUE_BYTES = 4 * 1024 * 1024

_HELLO_TIMEOUT_SECONDS = 10.0
_NAME_RE = re.compile(r"^[\w .@:-]{1,64}$", re.UNICODE)

# Orders viewer size requests: the newest one owns the PTY.
_SIZE_SEQ = itertools.count(1)


def _size_pair(cols: Any, rows: Any) -> Optional[tuple[int, int]]:
    if type(cols) is int and type(rows) is int and 1 <= cols <= 65535 and 1 <= rows <= 65535:
        return (cols, rows)
    return None


def _frame_timeout(payload_len: int) -> float:
    return _VIEWER_SEND_TIMEOUT_SECONDS + payload_len / _VIEWER_BYTES_PER_SECOND


class ByotViewer:
    """One browser socket attached to an external terminal.

    Its own sender task drains ``queue``, so a viewer that stops reading can
    only ever stall itself: nothing in the host's path awaits this socket.
    """

    def __init__(self, ws: WebSocket) -> None:
        self.ws = ws
        self.queue: asyncio.Queue[Any] = asyncio.Queue()
        self.queued = 0
        self.inflight = 0
        self.last_sent = time.monotonic()
        self.task: Optional[asyncio.Task] = None
        self.closed = False
        # The window size this viewer asked for, and when (a later request wins
        # when the size has to be handed back to a remaining viewer).
        self.size: Optional[tuple[int, int]] = None
        self.size_seq = 0

    def stalled(self, now: float) -> bool:
        """True when output is waiting and this socket has not taken any for too long."""
        return bool(self.queued) and now - self.last_sent > _frame_timeout(self.inflight)


class ByotHost:
    """One registered external terminal: its host socket plus attached viewers."""

    def __init__(self, ws: WebSocket, meta: dict[str, Any]) -> None:
        self.id = uuid.uuid4().hex
        self.ws = ws
        self.meta = meta
        self.created_at = time.time()
        self.viewers: dict[WebSocket, ByotViewer] = {}
        self.lock = asyncio.Lock()
        self.send_lock = asyncio.Lock()
        self.gone = False
        self.watchdog: Optional[asyncio.Task] = None
        # Output is retained even with no viewer attached: the host terminal outlives any
        # one browser socket, so a reconnect must not start on a blank screen.
        self.buffer = RingBuffer(BYOT_REPLAY_BYTES)
        # The host terminal's own size (hello, then its own SIGWINCH reports), the
        # size its PTY actually has as far as the dashboard knows, and who set it
        # last — a viewer-imposed size is handed back when that viewer leaves.
        self.native_size = _size_pair(meta.get("cols"), meta.get("rows"))
        self.pty_size = self.native_size
        self.pty_source = "host"

    def public(self) -> dict[str, Any]:
        size = self.pty_size or self.native_size
        return {
            "id": self.id,
            "name": self.meta.get("name") or self.id,
            "shell": self.meta.get("shell"),
            "cwd": self.meta.get("cwd"),
            "pid": self.meta.get("pid"),
            "cols": size[0] if size else None,
            "rows": size[1] if size else None,
            "viewers": len(self.viewers),
            "created_at": self.created_at,
        }


def _log_drop_failure(task: asyncio.Task) -> None:
    """A drop task's failure is a bug; report it instead of letting asyncio swallow it."""
    if task.cancelled():
        return
    error = task.exception()
    if error is not None:
        _log.warning("byot viewer drop failed", exc_info=error)


def _replayable_tail(data: bytes, *, truncated: bool) -> bytes:
    """Trim a ring-buffer snapshot to a byte a terminal can safely start at.

    When the buffer dropped its oldest bytes, the snapshot can begin inside an escape
    sequence; replaying that tail paints escape residue as text. Start at the first ESC
    found in the opening bytes instead (dropping a few characters of older output is
    harmless). A snapshot from a never-truncated buffer is a real stream start and is
    sent unchanged; so is one with no boundary nearby, so the screen is never empty.
    """
    if not data or not truncated:
        return data
    start = 0
    while start < min(3, len(data)) and 0x80 <= data[start] <= 0xBF:
        start += 1  # never begin mid-UTF-8 codepoint
    if data[start:start + 1] != b"\x1b":
        boundary = data.find(b"\x1b", start, start + 128)
        start = max(start, boundary)
    return data[start:]


class ByotRegistry:
    """Process-local registry of connected external terminals."""

    def __init__(self) -> None:
        self._hosts: dict[str, ByotHost] = {}
        self._lock = asyncio.Lock()
        # Strong references to the drop tasks: a bare create_task() result can be
        # garbage-collected mid-run, and their exceptions must not vanish.
        self._drops: set[asyncio.Task] = set()

    async def register(self, host: ByotHost) -> None:
        async with self._lock:
            self._hosts[host.id] = host

    async def unregister(self, byot_id: str) -> Optional[ByotHost]:
        async with self._lock:
            return self._hosts.pop(byot_id, None)

    async def get(self, byot_id: str) -> Optional[ByotHost]:
        async with self._lock:
            return self._hosts.get(byot_id)

    async def list(self) -> builtins.list[ByotHost]:
        async with self._lock:
            return sorted(self._hosts.values(), key=lambda h: h.created_at)

    async def attach(self, host: ByotHost, ws: WebSocket) -> None:
        """Announce the terminal, queue the replay, then register the viewer.

        Queueing happens under the host lock and sends happen in the viewer's own
        task, so append+snapshot+register is one atomic step (every byte reaches a
        viewer exactly once, in order) without any I/O holding the host's path.
        """
        async with host.lock:
            viewer = ByotViewer(ws)
            host.viewers[ws] = viewer
            viewer.queue.put_nowait(json.dumps({"type": "byot", **host.public()}))
            replay = _replayable_tail(host.buffer.snapshot(), truncated=host.buffer.truncated)
            if replay:
                viewer.queued = len(replay)
                viewer.queue.put_nowait(replay)
        viewer.task = asyncio.create_task(self._pump(host, viewer))

    async def detach(self, host: ByotHost, ws: WebSocket) -> None:
        viewer = host.viewers.get(ws)
        if viewer is None:
            return
        restore = await self._forget(host, viewer)
        if viewer.task is not None and viewer.task is not asyncio.current_task():
            viewer.task.cancel()
            viewer.task = None
        await self._hand_back_size(host, restore)

    async def broadcast(self, host: ByotHost, data: bytes) -> None:
        """Retain terminal output, then queue it for every attached viewer.

        Nothing here awaits a viewer socket, so a slow one cannot back-pressure
        the host. The yield keeps a host that never stops writing from starving
        the viewer sender tasks.
        """
        async with host.lock:
            host.buffer.append(data)
            viewers = list(host.viewers.values())
        for viewer in viewers:
            if viewer.closed:
                continue
            if viewer.queued + len(data) > BYOT_VIEWER_QUEUE_BYTES:
                # Too far behind to catch up: drop it (1001) so it redials onto a
                # fresh replay instead of holding a growing backlog.
                self._drop_stalled(host, viewer, "Terminal viewer fell behind; reconnect")
                continue
            viewer.queued += len(data)
            viewer.queue.put_nowait(data)
        await asyncio.sleep(0)

    async def resize_viewer(
        self, host: ByotHost, ws: WebSocket, cols: int, rows: int
    ) -> bool:
        """Apply a viewer's window size: remember it, own the PTY, tell the host."""
        viewer = host.viewers.get(ws)
        if viewer is None:
            return False
        viewer.size = (cols, rows)
        viewer.size_seq = next(_SIZE_SEQ)
        async with host.lock:
            host.pty_size = (cols, rows)
            host.pty_source = "viewer"
        return await self.send_control_to_host(
            host, {"type": "resize", "cols": cols, "rows": rows}
        )

    async def send_to_host(self, host: ByotHost, data: bytes) -> bool:
        try:
            async with host.send_lock:
                await host.ws.send_bytes(data)
            return True
        except (WebSocketDisconnect, RuntimeError, OSError):
            return False

    async def send_control_to_host(
        self, host: ByotHost, control: dict[str, Any]
    ) -> bool:
        try:
            async with host.send_lock:
                await host.ws.send_text(json.dumps(control))
            return True
        except (WebSocketDisconnect, RuntimeError, OSError):
            return False

    async def _pump(self, host: ByotHost, viewer: ByotViewer) -> None:
        """Send this viewer's frames in order, on its own task.

        No per-frame timer: a timeout scheduled per frame costs more than the
        send itself and caps the terminal at a few MB/s. A socket that stops
        taking bytes is found by the host's stall watchdog, which closes it and
        so makes the pending send fail.
        """
        while True:
            frame = await viewer.queue.get()
            is_text = isinstance(frame, str)
            payload = frame.encode("utf-8") if is_text else frame
            viewer.inflight = len(payload)
            try:
                if is_text:
                    await viewer.ws.send_text(frame)
                else:
                    await viewer.ws.send_bytes(frame)
            except (WebSocketDisconnect, RuntimeError, OSError):
                _log.debug("byot viewer send failed id=%s queued=%s", host.id, viewer.queued)
                await self._close_viewer(host, viewer, None)
                return
            except asyncio.CancelledError:
                raise
            else:
                viewer.last_sent = time.monotonic()
            finally:
                viewer.inflight = 0
                if not is_text:
                    viewer.queued = max(0, viewer.queued - len(payload))

    def start_watchdog(self, host: ByotHost) -> None:
        """Watch this host's viewers for sockets that stopped taking bytes."""
        host.watchdog = asyncio.create_task(self._watch(host))

    async def _watch(self, host: ByotHost) -> None:
        """Drop viewers whose socket has stopped taking bytes."""
        while not host.gone:
            await asyncio.sleep(_STALL_CHECK_SECONDS)
            now = time.monotonic()
            for viewer in list(host.viewers.values()):
                if viewer.closed or not viewer.stalled(now):
                    continue
                self._drop_stalled(
                    host, viewer, "Terminal viewer stopped reading; reconnect"
                )

    def _drop_stalled(self, host: ByotHost, viewer: ByotViewer, reason: str) -> None:
        viewer.closed = True
        _log.warning(
            "byot viewer dropped id=%s reason=%s queued=%s inflight=%s",
            host.id, reason, viewer.queued, viewer.inflight,
        )
        task = asyncio.create_task(
            self._close_viewer(host, viewer, WS_CLOSE_VIEWER_STALLED, reason)
        )
        self._drops.add(task)
        task.add_done_callback(self._drops.discard)
        task.add_done_callback(_log_drop_failure)

    async def _close_viewer(
        self, host: ByotHost, viewer: ByotViewer, code: Optional[int], reason: str = ""
    ) -> None:
        """Detach a viewer and close its socket (never its own pump task)."""
        viewer.closed = True
        restore = await self._forget(host, viewer)
        if viewer.task is not None and viewer.task is not asyncio.current_task():
            viewer.task.cancel()
            viewer.task = None
        try:
            if code is None:
                await asyncio.wait_for(viewer.ws.close(), timeout=5.0)
            else:
                await asyncio.wait_for(
                    viewer.ws.close(code=code, reason=reason), timeout=5.0
                )
        except (WebSocketDisconnect, RuntimeError, OSError, TimeoutError):
            _log.debug("byot viewer already closed")
        await self._hand_back_size(host, restore)

    async def _forget(self, host: ByotHost, viewer: ByotViewer) -> Optional[tuple[int, int]]:
        """Remove a viewer and pick the size the PTY should fall back to."""
        async with host.lock:
            if host.viewers.get(viewer.ws) is not viewer:
                return None
            del host.viewers[viewer.ws]
            return _restored_size(host)

    async def _hand_back_size(self, host: ByotHost, size: Optional[tuple[int, int]]) -> None:
        if size is None or host.gone:
            return
        await self.send_control_to_host(
            host, {"type": "resize", "cols": size[0], "rows": size[1]}
        )

    async def close_viewers(self, host: ByotHost, code: int, reason: str) -> None:
        """Close every viewer of a host that went away (its socket no longer exists)."""
        host.gone = True
        async with host.lock:
            viewers = list(host.viewers.values())
            host.viewers.clear()
        for viewer in viewers:
            viewer.closed = True
            if viewer.task is not None:
                viewer.task.cancel()
                viewer.task = None
        for viewer in viewers:
            try:
                await viewer.ws.close(code=code, reason=reason)
            except (WebSocketDisconnect, RuntimeError, OSError):
                _log.debug("BYOT viewer already closed")


def _restored_size(host: ByotHost) -> Optional[tuple[int, int]]:
    """The size the PTY should go back to after a viewer left (host lock held).

    Only a viewer-imposed size is handed back: the host's own SIGWINCH already
    resized the PTY itself, and re-sending its native size would undo a genuine
    local resize. The most recent remaining viewer owns the size next; with no
    viewer left the host terminal's own size does.
    """
    if host.pty_source != "viewer":
        return None
    sized = [viewer for viewer in host.viewers.values() if viewer.size is not None]
    want = max(sized, key=lambda v: v.size_seq).size if sized else host.native_size
    if want is None or want == host.pty_size:
        return None
    host.pty_size = want
    host.pty_source = "viewer" if sized else "host"
    return want


BYOT_REGISTRY = ByotRegistry()


def _sanitize_meta(hello: dict[str, Any]) -> dict[str, Any]:
    """Coerce the host hello frame into a safe metadata dict."""

    def _str(key: str, limit: int = 512) -> Optional[str]:
        value = hello.get(key)
        if value is None:
            return None
        value = str(value)[:limit]
        return value or None

    def _int(key: str) -> Optional[int]:
        value = hello.get(key)
        if isinstance(value, bool) or not isinstance(value, int):
            return None
        return value

    name = _str("name", 64)
    if name is not None and not _NAME_RE.match(name):
        name = None
    return {
        "name": name or f"terminal-{os.getpid()}",
        "shell": _str("shell", 256),
        "cwd": _str("cwd", 1024),
        "pid": _int("pid"),
        "cols": _int("cols"),
        "rows": _int("rows"),
    }


@router.get("/api/byot/sessions")
async def list_byot_sessions(request: Request) -> dict[str, Any]:
    """Live external terminals the Chat tab can attach to via ``?byot=<id>``."""
    _require_token(request)
    hosts = await BYOT_REGISTRY.list()
    return {"sessions": [h.public() for h in hosts]}


@router.websocket("/api/byot/host")
async def byot_host_ws(ws: WebSocket) -> None:
    """Host socket for ``hermes byot`` running in the external terminal."""
    gate = await _ws_gate(ws, "byot")
    if gate is None:
        return
    peer, mode, cred = gate
    await ws.accept()

    try:
        hello_raw = await asyncio.wait_for(
            ws.receive_text(), timeout=_HELLO_TIMEOUT_SECONDS
        )
        hello = json.loads(hello_raw)
        if not isinstance(hello, dict) or hello.get("type") != "hello":
            raise ValueError("first frame must be a JSON hello object")
    except WebSocketDisconnect:
        return
    except (TimeoutError, ValueError) as exc:
        await ws.close(code=4400, reason=_ws_close_reason(f"byot hello: {exc}"))
        return

    meta = _sanitize_meta(hello)
    host = ByotHost(ws, meta)
    await BYOT_REGISTRY.register(host)
    BYOT_REGISTRY.start_watchdog(host)
    _log.info(
        "byot host registered id=%s name=%s shell=%s cwd=%s peer=%s mode=%s cred=%s",
        host.id,
        host.meta.get("name"),
        host.meta.get("shell"),
        host.meta.get("cwd"),
        peer,
        mode,
        cred,
    )
    await ws.send_text(json.dumps({"type": "registered", "id": host.id}))

    try:
        while True:
            msg = await ws.receive()
            if msg.get("type") == "websocket.disconnect":
                break
            raw = msg.get("bytes")
            if raw is not None:
                await BYOT_REGISTRY.broadcast(host, raw)
                continue
            text = msg.get("text")
            if not isinstance(text, str) or not text:
                continue
            # Text frames that parse as JSON objects are host control frames
            # (e.g. the bridge reporting its window size); anything else is
            # terminal output.
            try:
                control = json.loads(text)
            except (json.JSONDecodeError, ValueError):
                control = None
            if isinstance(control, dict) and control.get("type"):
                if control.get("type") == "resize":
                    # The host's own SIGWINCH: its terminal is this size now, and
                    # the bridge already resized its PTY to match.
                    size = _size_pair(control.get("cols"), control.get("rows"))
                    if size is not None:
                        host.native_size = size
                        host.pty_size = size
                        host.pty_source = "host"
                continue
            await BYOT_REGISTRY.broadcast(host, text.encode("utf-8"))
    except WebSocketDisconnect:
        pass
    finally:
        await BYOT_REGISTRY.unregister(host.id)
        if host.watchdog is not None:
            host.watchdog.cancel()
            host.watchdog = None
        try:
            await BYOT_REGISTRY.close_viewers(
                host, BYOT_CLOSE_HOST_GONE, "External terminal disconnected"
            )
        except (WebSocketDisconnect, RuntimeError, OSError):
            _log.debug("BYOT viewer already closed")
        _log.info("byot host disconnected id=%s", host.id)


async def handle_byot_viewer(ws: WebSocket, byot_id: str) -> None:
    """Proxy a ``/api/pty?byot=<id>`` browser socket to an external terminal.

    Runs the viewer side of the BYOT stream: input (and resize escapes) from
    the browser go to the host; host output comes back as binary frames. The
    host session itself outlives this socket, so the browser can reconnect.
    """
    host = await BYOT_REGISTRY.get(byot_id)
    if host is None:
        await ws.send_text(
            "\r\n\x1b[31mExternal terminal is not connected. "
            "Run `hermes byot` in your terminal (e.g. iTerm), then attach again.\x1b[0m\r\n"
        )
        await ws.close(code=1011)
        return
    try:
        await BYOT_REGISTRY.attach(host, ws)
    except (WebSocketDisconnect, RuntimeError, OSError, TimeoutError):
        _log.debug("byot viewer attach failed id=%s", host.id)
        return
    _log.info("byot viewer attached id=%s", host.id)
    try:
        # Ask the host to repaint: a bounded byte replay cannot reconstruct a full-screen
        # program's current screen, but the redraw request makes it paint one.
        await BYOT_REGISTRY.send_control_to_host(host, {"type": "redraw"})
        while True:
            try:
                msg = await ws.receive()
            except RuntimeError:
                break
            if msg.get("type") == "websocket.disconnect":
                break
            raw = msg.get("bytes")
            if raw is None:
                text = msg.get("text")
                raw = text.encode("utf-8") if isinstance(text, str) else b""
            if not raw:
                continue
            # Resize escapes become a control frame for the host (never raw
            # bytes into the external terminal), matching /api/pty's rule
            # that the escape is consumed locally.
            match = _RESIZE_RE.match(raw)
            if match and match.end() == len(raw):
                await BYOT_REGISTRY.resize_viewer(
                    host, ws, int(match.group(1)), int(match.group(2))
                )
                continue
            if not await BYOT_REGISTRY.send_to_host(host, raw):
                break
    except WebSocketDisconnect:
        pass
    finally:
        await BYOT_REGISTRY.detach(host, ws)
