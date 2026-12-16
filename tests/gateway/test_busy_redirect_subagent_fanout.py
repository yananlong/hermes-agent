"""The channel gateway's redirect reaches the subagents the turn is blocked on.

``_try_agent_verb`` (``gateway/run_busy.py``) applies the busy-input correction to the running
agent: ``steer`` through ``_steer_running_agent``, which already fans the words out to
``_active_children``, and ``redirect`` for the default interrupt mode. A parent inside
``delegate_task`` drains its own buffer only after the tool returns — after the children finish —
so the redirected words must reach the running children too, exactly as a steer does
(``gateway/session_busy_controls.py::steer_active_children``).
"""

import threading

from gateway.run_busy import GatewayBusySessionMixin

TEXT = "use the postgres branch instead"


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


def test_a_redirect_fans_out_to_the_running_child():
    child = _Child()
    parent = _Parent([child])

    accepted = GatewayBusySessionMixin()._try_agent_verb(parent, "redirect", TEXT, "key")

    assert accepted is True
    assert parent.redirects == [TEXT]
    assert child.steered == [TEXT]
