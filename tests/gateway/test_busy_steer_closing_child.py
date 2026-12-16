"""A steer must not be counted for a child that has already closed steer acceptance.

``cleanup()`` drops a finished child's registry record (``agent/subagents/child_run.py``) before it
detaches the child from the parent's ``_active_children``. Between those two calls nothing in the
registry tracks the agent, so a fan-out over the parent's list can still see it. Queueing text there
would be counted as accepted although nothing will ever read it, and a journaled correction that was
counted that way settles as delivered and is lost.

Regression for the window between ``_unregister_subagent`` and ``_detach_child``.
"""
import threading
from contextlib import contextmanager

from agent.subagents import registry
from gateway.session_busy_controls import steer_active_children


class _Parent:
    def __init__(self, children=()):
        self._active_children = list(children)
        self._active_children_lock = threading.Lock()


class _Child:
    def __init__(self):
        self.steered = []

    def steer(self, text):
        self.steered.append(text)
        return True


@contextmanager
def _track(subagent_id, child):
    registry._register_subagent({'subagent_id': subagent_id, 'agent': child, 'goal': 'g'})
    try:
        yield
    finally:
        registry._active_subagents.pop(subagent_id, None)
        registry._recent_subagents.pop(subagent_id, None)


def test_a_live_child_still_takes_the_steer():
    child = _Child()
    parent = _Parent([child])

    with _track('live-child', child):
        accepted = steer_active_children(parent, 'focus on the failing rows')

    assert accepted == 1
    assert child.steered == ['focus on the failing rows']


def test_a_child_between_unregister_and_detach_takes_no_steer():
    child = _Child()
    parent = _Parent([child])

    with _track('closing-child', child):
        assert registry._close_subagent_steering('closing-child', child) is None
        # cleanup()'s order: the registry entry goes first, the detach from the parent's list later.
        assert registry._unregister_subagent('closing-child', agent=child, stopping=True) is not None
        assert child in parent._active_children, 'the detach has not run yet'

        accepted = steer_active_children(parent, 'too late for you')

    assert accepted == 0, 'a counted steer into a closing child settles the journal as delivered'
    assert child.steered == []


def test_a_child_that_closed_steering_is_skipped_while_its_record_remains():
    child = _Child()
    parent = _Parent([child])

    with _track('closed-child', child):
        assert registry._close_subagent_steering('closed-child', child) is None

        accepted = steer_active_children(parent, 'after the final drain')

    assert accepted == 0
    assert child.steered == []


def test_a_child_with_no_record_of_its_own_is_still_steered():
    """A child delegate_task did not register (a tool-built worker, a test double) has no record."""
    child = _Child()
    parent = _Parent([child])

    accepted = steer_active_children(parent, 'keep going')

    assert accepted == 1
    assert child.steered == ['keep going']
