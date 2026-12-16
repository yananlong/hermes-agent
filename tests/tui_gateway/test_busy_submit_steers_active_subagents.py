"""Text typed into a busy chat reaches the subagents the turn is blocked on.

``prompt.submit`` on a running session lands in ``_handle_busy_submit``
(``tui_gateway/session_auto_continue.py``), which applies ``display.busy_input_mode``: ``steer``
queues the text on the parent agent, the default ``interrupt`` mode redirects it. A parent inside
``delegate_task`` drains its own buffer only after the tool returns — after the children finish —
so an accepted correction must also reach its running children
(``gateway/session_busy_controls.py::steer_active_children``), the same rule the sibling
``session.steer`` / ``session.redirect`` handlers (``tui_gateway/methods_session_interrupt.py``)
and the channel busy path already apply.
"""

import threading

import pytest

from tui_gateway import server

TEXT = "focus on rows 10-20"


class _Child:
    """A running subagent: ``steer`` is its own user-message queue."""

    def __init__(self):
        self.steered = []
        self._delegate_id = "child-1"

    def steer(self, text):
        self.steered.append(text)
        return True


class _Parent:
    """A turn's agent, blocked inside ``delegate_task`` with one live child."""

    _supports_active_turn_redirect = True

    def __init__(self, children):
        self.steers, self.redirects = [], []
        self._active_children = list(children)
        self._active_children_lock = threading.Lock()

    def steer(self, text):
        self.steers.append(text)
        return True

    def redirect(self, text):
        self.redirects.append(text)
        return True


def _session(agent):
    return {
        "agent": agent,
        "session_key": "session-key",
        "history": [],
        "history_lock": threading.Lock(),
        "history_version": 0,
        "running": True,
        "transport": None,
        "attached_images": [],
    }


def _busy_submit(mode, monkeypatch):
    monkeypatch.setattr(server, "_load_busy_input_mode", lambda: mode)
    monkeypatch.setattr(server, "_session_compression_in_flight", lambda session: False)
    child = _Child()
    parent = _Parent([child])
    resp = server._handle_busy_submit("r1", "sid", _session(parent), TEXT, "ws-1")
    return resp, parent, child


def test_busy_steer_mode_reaches_the_running_child(monkeypatch):
    resp, parent, child = _busy_submit("steer", monkeypatch)

    assert resp["result"]["status"] == "steered", resp
    assert parent.steers == [TEXT]
    # The child is the work the parent is blocked on: it reads the words now, exactly once.
    assert child.steered == [TEXT]


def test_busy_redirect_mode_reaches_the_running_child(monkeypatch):
    """The default busy mode (interrupt → redirect) is the same correction through another verb."""
    resp, parent, child = _busy_submit("interrupt", monkeypatch)

    assert resp["result"]["status"] == "redirected", resp
    assert parent.redirects == [TEXT]
    assert child.steered == [TEXT]
