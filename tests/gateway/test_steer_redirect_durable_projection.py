"""A canonical steer/redirect correction survives into storage and the resume projection.

The reported symptom (a ``session.redirect`` receipt ``redirected`` whose text never painted)
splits into a client-side bubble problem and a backend question: does the authority-side path
deliver the correction into the durable transcript so every later resume/restart shows it?
These contracts pin the backend half — the agent's real flush writing the correction row and
the sidecar's own display projection serving it — so a backend regression of this class is
distinguishable from a renderer one. Both accepted shapes are covered:

- redirect while a model request runs: the loop's iteration-start apply
  (``_apply_active_turn_redirect``) appends the correction as a user row whose ``content`` is
  the user's words and whose ``api_content`` carries the interrupted-response scaffold;
- steer while tools run: the post-tool-batch drain appends ``steer_user_row`` (marker-wrapped
  content, ``display_kind="steer"``).

Beyond the delivered row, the authority's correction journal (``gateway.session_corrections``)
pins the durability of the ACCEPTANCE itself — the windows the delivered-row path leaves open:

- an accepted correction is durable at the ack (before any loop iteration), so a Stop/restart
  before the apply cannot discard the words: they settle back into the FIFO and run as the
  user's own next turn, exactly once (idempotent ``correction:<id>`` admission);
- a latched steer whose turn never builds its agent is requeued at settlement, not dropped;
- a reconnect can see the undelivered words (the resume ``inflight.corrections`` projection)
  and every attached client learns them live (the replayable ``correction`` event);
- a store failure at acknowledgement refuses the RPC instead of acking volatile text;
- concurrent corrections settle per ticket, by their own verb's seam.
"""
import asyncio
import json
import logging
import threading
from types import SimpleNamespace

import pytest

from agent.interrupt_control import InterruptControlMixin
from gateway import session_corrections
from gateway.session_busy_controls import correct
from persistence.conversation.messages import ConversationRequest
from persistence.core.errors import AuthorityRefusal
from tests.fixtures.storage_read import conversation
from tests.gateway.test_session_authority_cancel_settlement import ACTOR, REF, _authority, _submit, _wire_turn_agent
from tui_gateway.contracts.registry import CANONICAL_METHODS, check_result

STEER_TEXT = 'RIVER_STEER_9173'


class _CorrectingAgent(InterruptControlMixin):
    """AIAgent seam shell: the real interrupt/redirect/steer control plus the real per-turn
    flush, against the authority's storage handle."""

    _supports_active_turn_redirect = True

    def __init__(self, db, session_id):
        from run_agent import AIAgent
        self._session_db = db
        self.persistence = db
        self._session_db_created = True
        self._persist_disabled = False
        self.session_id = session_id
        self._session_persist_lock = None
        self._flushed_db_message_ids = set()
        self._flushed_db_message_session_id = None
        self._last_flushed_db_idx = 0
        self._persist_user_message_idx = None
        self._persist_user_message_override = None
        self._persist_user_message_timestamp = None
        self._pending_cli_user_message = None
        self.context_compressor = SimpleNamespace(compression_count=0)
        self._ensure_db_session = lambda: None
        self.quiet_mode = True
        self._model_request_active = threading.Event()
        self._interrupt_requested = False
        self._interrupt_message = None
        self._tool_interrupt_reason = None
        self._hard_interrupt_requested = threading.Event()
        self._interrupt_thread_signal_pending = False
        self._pending_steer = None
        self._executing_tools = False
        self._steer_fates = {}
        self._current_streamed_assistant_text = ''
        # ``interrupt()`` seams (the Stop scenario reaches the real control surface).
        self._execution_thread_id = None
        self._active_children = ()
        self._active_children_lock = threading.Lock()
        self._turn_user_intervened = False
        # The flush is the real AIAgent one (it stamps _row_id and the persisted marker);
        # the redirect apply reads the real think-block stripper.
        self._flush_messages_to_session_db_unlocked = (
            AIAgent._flush_messages_to_session_db_unlocked.__get__(self, AIAgent))
        self._strip_think_blocks = AIAgent._strip_think_blocks.__get__(self, AIAgent)

    def _persist_session(self, messages, conversation_history):
        from run_agent import AIAgent
        AIAgent._flush_messages_to_session_db.__get__(self, AIAgent)(messages, conversation_history)


def _display_rows(db, authority):
    """The resume/transcript projection (``display_projection``) of every stored row."""
    from gateway.session_controls import display_projection, model_only
    rows = conversation(db, 's', ConversationRequest(include_row_ids=True))
    return rows, [m for m in display_projection([r for r in rows if not model_only(r)], authority.profile_id)]


def _journal_entries(store):
    """The durable journal's entries, read straight from the profile store."""
    raw = store.state_meta.get(session_corrections._doc_key('s'))
    return (json.loads(raw).get('entries') or []) if raw else []


@pytest.mark.asyncio
async def test_accepted_redirect_lands_in_storage_and_the_resume_projection(tmp_path, monkeypatch):
    from agent.conversation_loop import _apply_active_turn_redirect
    from gateway import session_finite

    db, authority = _authority(tmp_path, monkeypatch)
    agent = _CorrectingAgent(db, 's')
    claimed = asyncio.Event()
    applied = asyncio.Event()

    async def execute(authority, ref, row):
        claimed.set()
        await asyncio.wait_for(applied.wait(), 5)
        return 'done'
    monkeypatch.setattr(session_finite, 'execute_finite_admission', execute)

    connection = SimpleNamespace(authority=authority, actor=ACTOR)
    with db:
        await _submit(authority, 'wait')
        await asyncio.wait_for(claimed.wait(), 5)
        generation = authority._handle(REF).execution_generation
        await asyncio.to_thread(_wire_turn_agent, authority, generation, agent)

        # Mid-model-request: redirect() buffers the correction and cancels only the request.
        agent._model_request_active.set()
        reply = await correct(connection, REF, {'session_id': 's', 'text': STEER_TEXT,
                                                'execution_generation': generation}, verb='redirect')
        assert reply['status'] == 'redirected', reply

        # The retried iteration start drains the redirect, appends the correction row, persists.
        call = {'id': 'c1', 'type': 'function', 'function': {'name': 'terminal', 'arguments': '{"command":"sleep 20"}'}}
        messages = [{'role': 'user', 'content': 'wait', 'timestamp': 1.0},
                    {'role': 'assistant', 'content': 'checking', 'tool_calls': [call], 'timestamp': 2.0},
                    {'role': 'tool', 'tool_call_id': 'c1', 'content': 'RAW_TOOL_BODY_4417', 'timestamp': 3.0},
                    {'role': 'assistant', 'content': 'partial answer', 'timestamp': 4.0}]
        agent._persist_user_message_idx = 0
        drained = agent._drain_pending_redirect()
        assert drained == STEER_TEXT
        _apply_active_turn_redirect(agent, messages, drained)
        agent._persist_session(messages, [])
        applied.set()
        await asyncio.wait_for(authority.sessions['s'].task, 5)

        rows, visible = _display_rows(db, authority)

    # Durable: the correction is its own user row — the user's words in ``content``, the
    # interrupted-response scaffold confined to the ``api_content`` replay sidecar.
    correction = [row for row in rows if row['role'] == 'user' and row['content'] == STEER_TEXT]
    assert len(correction) == 1, rows
    assert correction[0]['api_content'] and 'interrupted assistant response' in correction[0]['api_content']
    # And every later resume/transcript read paints it as a user bubble.
    assert any(m.get('role') == 'user' and (m.get('text') or '').strip() == STEER_TEXT for m in visible), visible
    # The projected row carries the display-only identity a resume uses to tell this durable
    # correction from an opening prompt carrying the same words.
    assert [m.get('correction') for m in visible if m.get('role') == 'user'] == [None, True], visible
    # The interrupted-response scaffold and the raw tool payload stay off the rendered rows:
    # the words are the user's own, and no tool JSON leaks into the transcript.
    rendered = ' '.join(str(m.get('text') or '') for m in visible)
    assert 'interrupted assistant response' not in rendered
    assert 'RAW_TOOL_BODY_4417' not in rendered
    assert 'tool_calls' not in rendered


@pytest.mark.asyncio
async def test_accepted_steer_lands_unwrapped_in_the_resume_projection(tmp_path, monkeypatch):
    from agent.prompt_builder import steer_user_row
    from gateway import session_finite

    db, authority = _authority(tmp_path, monkeypatch)
    agent = _CorrectingAgent(db, 's')
    claimed = asyncio.Event()
    steered = asyncio.Event()

    async def execute(authority, ref, row):
        claimed.set()
        await asyncio.wait_for(steered.wait(), 5)
        return 'done'
    monkeypatch.setattr(session_finite, 'execute_finite_admission', execute)

    connection = SimpleNamespace(authority=authority, actor=ACTOR)
    with db:
        await _submit(authority, 'wait')
        await asyncio.wait_for(claimed.wait(), 5)
        generation = authority._handle(REF).execution_generation
        await asyncio.to_thread(_wire_turn_agent, authority, generation, agent)

        # Tools executing: the correction rides the steer buffer (redirect degrades the same way).
        agent._executing_tools = True
        reply = await correct(connection, REF, {'session_id': 's', 'text': STEER_TEXT,
                                                'execution_generation': generation}, verb='steer')
        assert reply['status'] == 'queued', reply

        # The post-tool-batch drain appends the standalone steer row, then the turn persists.
        call = {'id': 'c1', 'type': 'function', 'function': {'name': 'terminal', 'arguments': '{}'}}
        messages = [{'role': 'user', 'content': 'wait', 'timestamp': 1.0},
                    {'role': 'assistant', 'content': 'checking', 'tool_calls': [call], 'timestamp': 2.0},
                    {'role': 'tool', 'tool_call_id': 'c1', 'content': 'ok', 'timestamp': 3.0}]
        agent._persist_user_message_idx = 0
        drained = agent._drain_pending_steer()
        assert drained == STEER_TEXT
        messages.append(steer_user_row(drained))
        agent._persist_session(messages, [])
        steered.set()
        await asyncio.wait_for(authority.sessions['s'].task, 5)

        rows, visible = _display_rows(db, authority)

    # Durable as a typed steer row: the marker the model needs stays in stored ``content``...
    stored = [row for row in rows if row.get('display_kind') == 'steer']
    assert len(stored) == 1, rows
    assert 'OUT-OF-BAND USER MESSAGE' in stored[0]['content']
    # ...and the projection a resume serves shows the user's own words, not the marker.
    steers = [m for m in visible if m.get('role') == 'user' and m.get('display_kind') == 'steer']
    assert len(steers) == 1, visible
    assert steers[0]['text'].strip() == STEER_TEXT
    # The opening prompt is not a correction; the steer row is, by identity not wording.
    assert [m.get('correction') for m in visible if m.get('role') == 'user'] == [None, True], visible


@pytest.mark.asyncio
async def test_accepted_redirect_is_durable_at_the_ack_and_survives_a_stop(tmp_path, monkeypatch, caplog):
    """The pre-fix loss window: an accepted redirect lived only in the agent's buffer until the
    loop's next iteration, and a Stop in that window silently discarded the words. The journal
    makes the ack durable first; a Stop then settles the entry back into the FIFO, so the words
    run as the user's own next turn — exactly once."""
    from gateway import session_finite

    db, authority = _authority(tmp_path, monkeypatch)
    agent = _CorrectingAgent(db, 's')
    claimed, release = asyncio.Event(), asyncio.Event()
    executed = []

    async def execute(authority, ref, row):
        claimed.set()
        executed.append(row['request_id'])
        await asyncio.wait_for(release.wait(), 5)
        return 'done'
    monkeypatch.setattr(session_finite, 'execute_finite_admission', execute)

    connection = SimpleNamespace(authority=authority, actor=ACTOR)
    with db:
        await _submit(authority, 'wait')
        await asyncio.wait_for(claimed.wait(), 5)
        generation = authority._handle(REF).execution_generation
        await asyncio.to_thread(_wire_turn_agent, authority, generation, agent)

        agent._model_request_active.set()
        reply = await correct(connection, REF, {'session_id': 's', 'text': STEER_TEXT,
                                                 'execution_generation': generation}, verb='redirect')
        assert reply['status'] == 'redirected', reply
        correction_id = reply['correction_id']
        # The ack is the wire contract's shape: the journal ticket it carries is the contract's
        # optional ``correction_id`` (the accepted live 'correction' event reuses it for dedupe).
        CANONICAL_METHODS['session.redirect'].result.model_validate(reply)
        # ...and the gateway's own dispatch check (``check_result``) reports no violation.
        with caplog.at_level(logging.ERROR, logger='tui_gateway.contracts.registry'):
            check_result(CANONICAL_METHODS['session.redirect'], reply)
        assert 'violates its wire contract' not in caplog.text

        # Durable BEFORE the loop applied anything, and a reconnect sees the words.
        assert [e['id'] for e in _journal_entries(db)] == [correction_id]
        live = authority.sessions['s']
        inflight = await session_corrections.inflight(authority, REF, live, authority._handle(REF))
        assert inflight['corrections'] == [STEER_TEXT], inflight
        # Parallel ticket: the identity a client dedupes a replayed accepted frame with
        # after the attach watermark, without comparing wording.
        assert inflight['correction_ids'] == [correction_id], inflight
        assert inflight['correction_offsets'] == [0]

        # The Stop clears the in-memory buffer (the pre-fix loss); the journal keeps the words.
        await authority.interrupt(ACTOR, REF, generation)
        assert agent._pending_redirect is None
        release.set()
        await asyncio.wait_for(authority.sessions['s'].task, 5)
        assert executed == ['wait', f'correction:{correction_id}'], executed
        assert _journal_entries(authority.persistence) == [], 'the requeued entry leaves the journal'
        requeued, = [row for row in authority.persistence.admissions.list(session_id='s', pending_only=False)
                     if row.request_id == f'correction:{correction_id}']
        assert (requeued.status, requeued.outcome) == ('terminal', 'completed')


@pytest.mark.asyncio
async def test_latched_steer_whose_agent_is_never_built_is_requeued_not_lost(tmp_path, monkeypatch, caplog):
    """The pre-agent-adoption latch: an acknowledged steer waited for the claim's agent, and a
    turn that never built one dropped it at settlement. The journal requeues it instead."""
    from gateway import session_finite

    db, authority = _authority(tmp_path, monkeypatch)
    claimed, release = asyncio.Event(), asyncio.Event()
    executed = []

    async def execute(authority, ref, row):
        claimed.set()
        executed.append(row['request_id'])
        await asyncio.wait_for(release.wait(), 5)
        return 'done'
    monkeypatch.setattr(session_finite, 'execute_finite_admission', execute)

    connection = SimpleNamespace(authority=authority, actor=ACTOR)
    with db:
        await _submit(authority, 'building')
        await asyncio.wait_for(claimed.wait(), 5)
        generation = authority._handle(REF).execution_generation

        reply = await correct(connection, REF, {'session_id': 's', 'text': STEER_TEXT,
                                                 'execution_generation': generation}, verb='steer')
        assert reply['status'] == 'queued', reply  # latched for the agent this claim adopts
        CANONICAL_METHODS['session.steer'].result.model_validate(reply)
        with caplog.at_level(logging.ERROR, logger='tui_gateway.contracts.registry'):
            check_result(CANONICAL_METHODS['session.steer'], reply)
        assert 'violates its wire contract' not in caplog.text
        assert authority.pending_steers['s'][1] == [(reply['correction_id'], STEER_TEXT, None)]

        release.set()  # the turn ends without ever building its agent
        await asyncio.wait_for(authority.sessions['s'].task, 5)
        assert executed == ['building', f"correction:{reply['correction_id']}"], executed
        assert _journal_entries(authority.persistence) == []


@pytest.mark.asyncio
async def test_a_drained_steer_settles_to_removal_and_never_requeues(tmp_path, monkeypatch):
    """Delivered corrections must not double-run: the turn's drain consumed the ticket, so
    settlement drops the journal entry and queues nothing."""
    from gateway import session_finite

    db, authority = _authority(tmp_path, monkeypatch)
    agent = _CorrectingAgent(db, 's')
    claimed, steered = asyncio.Event(), asyncio.Event()
    executed, drained = [], None

    async def execute(authority, ref, row):
        claimed.set()
        executed.append(row['request_id'])
        await asyncio.wait_for(steered.wait(), 5)
        return 'done'
    monkeypatch.setattr(session_finite, 'execute_finite_admission', execute)

    connection = SimpleNamespace(authority=authority, actor=ACTOR)
    with db:
        await _submit(authority, 'wait')
        await asyncio.wait_for(claimed.wait(), 5)
        generation = authority._handle(REF).execution_generation
        await asyncio.to_thread(_wire_turn_agent, authority, generation, agent)

        agent._executing_tools = True
        reply = await correct(connection, REF, {'session_id': 's', 'text': STEER_TEXT,
                                                'execution_generation': generation}, verb='steer')
        assert reply['status'] == 'queued', reply

        drained = agent._drain_pending_steer()  # the turn's post-tool-batch drain
        assert drained == STEER_TEXT
        steered.set()
        await asyncio.wait_for(authority.sessions['s'].task, 5)
        assert executed == ['wait'], executed
        assert _journal_entries(authority.persistence) == []
        assert not [row for row in authority.persistence.admissions.list(session_id='s', pending_only=False)
                    if row.request_id.startswith('correction:')]


@pytest.mark.asyncio
async def test_other_attached_clients_receive_the_accepted_correction_live(tmp_path, monkeypatch):
    """Multi-client viewing: the submitting client paints its own optimistic bubble; every
    other attached viewer gets the words as a durable ``correction`` event frame."""
    from gateway import session_finite

    db, authority = _authority(tmp_path, monkeypatch)
    agent = _CorrectingAgent(db, 's')
    claimed, steered = asyncio.Event(), asyncio.Event()
    frames = []

    async def execute(authority, ref, row):
        claimed.set()
        await asyncio.wait_for(steered.wait(), 5)
        return 'done'
    monkeypatch.setattr(session_finite, 'execute_finite_admission', execute)

    connection = SimpleNamespace(authority=authority, actor=ACTOR)
    with db:
        await _submit(authority, 'wait')
        await asyncio.wait_for(claimed.wait(), 5)
        generation = authority._handle(REF).execution_generation
        await asyncio.to_thread(_wire_turn_agent, authority, generation, agent)
        authority.sessions['s'].event_stream.observers.add(frames.append)

        agent._executing_tools = True
        reply = await correct(connection, REF, {'session_id': 's', 'text': STEER_TEXT,
                                                'execution_generation': generation}, verb='steer')
        assert reply['status'] == 'queued', reply
        # The frame is published INSIDE the RPC, before the acknowledgement can reach the
        # submitting client on the same socket: that client sees the words first and dedupes
        # its own optimistic paint by the journal ticket (app/correctionFanout.ts).
        published = [f['params']['payload'] for f in frames if f['params']['type'] == 'correction']
        assert [p['correction_id'] for p in published] == [reply['correction_id']], published
        # The turn's drain consumes the steer, so settlement settles to removal (no requeue frame).
        assert agent._drain_pending_steer() == STEER_TEXT
        steered.set()
        await asyncio.wait_for(authority.sessions['s'].task, 5)

    accepted = [f['params'] for f in frames if f['params']['type'] == 'correction']
    assert len(accepted) == 1, [f['params']['type'] for f in frames]
    payload = accepted[0]['payload']
    assert (payload['text'], payload['verb'], payload['status'],
            payload['execution_generation']) == (STEER_TEXT, 'steer', 'accepted', generation)
    assert payload['correction_id'] == reply['correction_id']


@pytest.mark.asyncio
async def test_a_store_failure_at_acknowledgement_refuses_instead_of_acking_volatile_text(
        tmp_path, monkeypatch):
    from gateway import session_finite

    db, authority = _authority(tmp_path, monkeypatch)
    agent = _CorrectingAgent(db, 's')
    claimed, steered = asyncio.Event(), asyncio.Event()

    async def execute(authority, ref, row):
        claimed.set()
        await asyncio.wait_for(steered.wait(), 5)
        return 'done'
    monkeypatch.setattr(session_finite, 'execute_finite_admission', execute)

    def refused(*args, **kwargs):
        raise OSError('disk full')

    connection = SimpleNamespace(authority=authority, actor=ACTOR)
    with db:
        await _submit(authority, 'wait')
        await asyncio.wait_for(claimed.wait(), 5)
        generation = authority._handle(REF).execution_generation
        await asyncio.to_thread(_wire_turn_agent, authority, generation, agent)
        agent._executing_tools = True
        repo = authority.persistence.state_meta
        saved = repo.set, repo.replace
        repo.set = repo.replace = refused

        with pytest.raises(AuthorityRefusal) as raised:
            await correct(connection, REF, {'session_id': 's', 'text': STEER_TEXT,
                                            'execution_generation': generation}, verb='steer')
        assert raised.value.reason == 'storage_unavailable'
        assert authority.sessions['s'].corrections == []
        repo.set, repo.replace = saved
        steered.set()
        await asyncio.wait_for(authority.sessions['s'].task, 5)
        assert _journal_entries(authority.persistence) == []


def test_projection_tags_correction_rows_by_identity_not_wording():
    """A durable correction row says what it is, so resume never has to guess from its text.

    The opening prompt may legitimately repeat the correction's words; only a steer row's
    ``display_kind`` or a redirect row's interrupted-response sidecar marks the row whose
    journal copy must not be painted again.
    """
    from agent.prompt_builder import steer_user_row
    from tui_gateway import server

    opening = {'content': 'repeat', 'role': 'user', 'row_id': 1, 'timestamp': 1.0}
    assistant = {'content': 'working', 'role': 'assistant', 'row_id': 2, 'timestamp': 2.0}
    steer = {**steer_user_row('repeat'), 'row_id': 3, 'timestamp': 3.0}
    redirect = {'api_content': ('[Context from the interrupted assistant response]\n'
                                '[This response was interrupted by a user correction.]\n\nrepeat'),
                'content': 'repeat', 'role': 'user', 'row_id': 4, 'timestamp': 4.0}

    projected = server._history_to_messages(  # ty: ignore[missing-attribute] -- bound from session_history at import
        [opening, assistant, steer, redirect])
    users = [message for message in projected if message.get('role') == 'user']

    assert [message.get('correction') for message in users] == [None, True, True], users
    assert [message.get('text') for message in users] == ['repeat', 'repeat', 'repeat']


@pytest.mark.asyncio
async def test_concurrent_corrections_settle_per_ticket_without_cross_withdraw(tmp_path, monkeypatch):
    """Two corrections accepted in one window (a steer and a redirect that degrades to a steer
    while tools run) each carry their own ticket; the drain consumes both and settlement
    removes both — no requeue, no cross-verb interference."""
    from gateway import session_finite

    db, authority = _authority(tmp_path, monkeypatch)
    agent = _CorrectingAgent(db, 's')
    claimed, steered = asyncio.Event(), asyncio.Event()
    executed = []

    async def execute(authority, ref, row):
        claimed.set()
        executed.append(row['request_id'])
        await asyncio.wait_for(steered.wait(), 5)
        return 'done'
    monkeypatch.setattr(session_finite, 'execute_finite_admission', execute)

    connection = SimpleNamespace(authority=authority, actor=ACTOR)
    with db:
        await _submit(authority, 'wait')
        await asyncio.wait_for(claimed.wait(), 5)
        generation = authority._handle(REF).execution_generation
        await asyncio.to_thread(_wire_turn_agent, authority, generation, agent)

        agent._executing_tools = True
        replies = await asyncio.gather(
            correct(connection, REF, {'session_id': 's', 'text': 'first steer',
                                      'execution_generation': generation}, verb='steer'),
            correct(connection, REF, {'session_id': 's', 'text': 'second as redirect',
                                      'execution_generation': generation}, verb='redirect'),
        )
        assert {reply['status'] for reply in replies} == {'queued', 'redirected'}
        assert len({reply['correction_id'] for reply in replies}) == 2

        drained = agent._drain_pending_steer()
        # Two concurrent submissions race for admission; the drain joins the buffered
        # parts in lock-arrival order, so the contract is WHICH steers were consumed,
        # not the order two racing submits happened to acquire the lock in.
        assert drained is not None and set(drained.split('\n')) == {'first steer', 'second as redirect'}
        steered.set()
        await asyncio.wait_for(authority.sessions['s'].task, 5)
        assert _journal_entries(authority.persistence) == []

    assert executed == ['wait'], executed
