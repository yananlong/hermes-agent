"""Durable journal of accepted ``session.steer`` / ``session.redirect`` corrections.

An accepted correction used to live only in the agent's in-memory buffer until the
conversation loop's next iteration appended its durable row, so a Stop/restart in
that window silently dropped words the client had already been told were accepted,
and a reconnect could not show them. The authority now journals every accepted
correction in the profile's store BEFORE the acknowledgement leaves:

- ``accept`` appends one entry and flushes it durably (``state_meta``); a store
  failure refuses the RPC (``storage_unavailable``) so no client is told
  "accepted" without durability — the atomic acknowledgement/persistence edge.
- The turn loop's delivery is unchanged: the buffered steer/redirect still becomes
  the durable user row at the iteration boundary, so model content, its position
  relative to assistant/tool rows and the prompt cache are untouched. The journal
  only holds entries whose row has not landed yet.
- At the claim's settlement the journal decides per entry (by the agent's ticket
  fate, like ``steer_transfers``): a drain consumed it → the entry is dropped; the
  turn ended without delivering (hard stop, restart, redirect-cap, a latch whose
  agent was never built) → the text is requeued as the user's own queued admission
  (``request_id = 'correction:<id>'`` — idempotent across retries and crashes), so
  no accepted text is ever lost; entries left by an earlier dead generation (a
  crash mid-settlement) are reconciled the same conservative way.
- A resume projects the still-undelivered entries of the running generation as the
  contract's ``inflight.corrections`` plus the parallel ``inflight.correction_ids``
  tickets (and zeroed ``correction_offsets``: canonical streams partial assistant
  text per frame, not as one buffer, so the arrival order of the list is the order
  the client must paint), and an accepted correction is published to every attached
  viewer as a replayable ``correction`` event, so other clients see the words live
  instead of only on the next resume.

Scope: the journal is per session, generation-fenced by the entries' recorded
``generation``; the store is the profile's own (``authority_persistence``), so
profile scope follows the session's owner automatically. The journal never reaches
the model or the transcript itself.
"""
import asyncio
import json
import logging
import time
import uuid

from gateway.session_persistence import authority_persistence
from persistence.core.errors import AuthorityRefusal

logger = logging.getLogger(__name__)

_DOC_PREFIX = 'gateway.corrections.v1.'
# Entry states (in-memory only): 'agent' — delivered to the turn's agent (or latched
# and adopted); 'latched' — waiting for the generation's agent; 'requeued' — already
# handed back as a queued admission, only its journal removal may remain.
AGENT = 'agent'
LATCHED = 'latched'
REQUEUED = 'requeued'


class CorrectionEntry:
    """One accepted correction: the durable record and its delivery state."""

    __slots__ = ('at', 'capabilities', 'generation', 'id', 'principal', 'state', 'text',
                 'transport', 'verb')

    def __init__(self, *, id, verb, text, generation, principal, capabilities,
                 transport, at, state=AGENT):
        self.id = id
        self.verb = verb
        self.text = text
        self.generation = generation
        self.principal = principal
        self.capabilities = tuple(capabilities)
        self.transport = transport
        self.at = at
        self.state = state

    def to_json(self):
        return {'id': self.id, 'verb': self.verb, 'text': self.text,
                'generation': self.generation, 'principal': self.principal,
                'capabilities': list(self.capabilities), 'transport': self.transport,
                'at': self.at}

    @classmethod
    def from_json(cls, data):
        return cls(id=data['id'], verb=data['verb'], text=data['text'],
                   generation=data['generation'], principal=data['principal'],
                   capabilities=data.get('capabilities') or (), transport=data.get('transport'),
                   at=data.get('at') or 0.0)

    def actor(self, profile_id):
        from gateway.session_contract import SessionActor
        return SessionActor(self.principal, profile_id, frozenset(self.capabilities),
                            self.transport or 'correction-settlement')


def _doc_key(session_id):
    return _DOC_PREFIX + session_id


def _parse_doc(raw):
    """The stored entries of *raw* (None when absent, () on a corrupt or empty doc)."""
    if not raw:
        return None
    try:
        entries = json.loads(raw).get('entries') or []
    except (TypeError, ValueError):
        logger.warning('Discarding unparsable corrections journal doc (%d bytes)', len(raw))
        return ()
    out = []
    for item in entries:
        try:
            out.append(CorrectionEntry.from_json(item))
        except (KeyError, TypeError, ValueError):
            logger.warning('Dropping malformed corrections journal entry')
    return out


def _serialize(entries):
    return json.dumps({'entries': [entry.to_json() for entry in entries]},
                      separators=(',', ':'), sort_keys=True)


class _Raced(Exception):
    """The stored doc changed since this owner last read it (ownership handover)."""


def _write_doc(authority, session_id, expected, doc):
    """One durable write of the session's journal; returns the doc, or raises ``_Raced``."""
    store = authority_persistence(authority)
    key = _doc_key(session_id)
    if expected is None:
        # Never stored at load time; the first write creates it. A cross-owner race
        # here can only clobber another owner's concurrent write of the SAME session,
        # which ownership fencing makes transient at worst (the next write re-reads).
        store.state_meta.set(key, doc)
        return doc
    if store.state_meta.replace(key, expected, doc):
        return doc
    if store.state_meta.get(key) == doc:
        return doc  # an exact retry already committed this shape
    raise _Raced(store.state_meta.get(key))


async def ensure_loaded(authority, ref, live):
    """Load the session's journal from the store once (off-lock read, locked publish)."""
    if live.corrections_loaded:
        return
    raw = await asyncio.to_thread(authority_persistence(authority).state_meta.get,
                                  _doc_key(ref.session_id))
    with live.event_stream.lock:
        if live.corrections_loaded:
            return  # a concurrent loader (or mutation) already published newer state
        parsed = _parse_doc(raw)
        live.corrections = [] if parsed is None else list(parsed)
        live.corrections_doc = raw if parsed is not None else None
        live.corrections_loaded = True


async def _flush(authority, ref, live):
    """Persist the in-memory journal; serialised per session so writes commit in order."""
    async with live.corrections_write:
        for _ in range(3):
            with live.event_stream.lock:
                doc = _serialize(live.corrections)
                expected = live.corrections_doc
            try:
                committed = await asyncio.to_thread(_write_doc, authority, ref.session_id,
                                                    expected, doc)
                break
            except _Raced as raced:
                stored = _parse_doc(raced.args[0]) or ()
                known = {entry.id for entry in live.corrections}
                with live.event_stream.lock:
                    live.corrections_doc = raced.args[0]
                    live.corrections[:] = sorted(
                        [*live.corrections, *(e for e in stored if e.id not in known)],
                        key=lambda e: (e.at, e.id))
        else:
            raise AuthorityRefusal('storage_unavailable')
        with live.event_stream.lock:
            live.corrections_doc = committed


async def accept(authority, ref, live, *, verb, text, generation, actor):
    """Journal one accepted correction durably; the ack may only follow this commit."""
    from persistence.core.errors import STORE_FAILURES
    entry = CorrectionEntry(id=uuid.uuid4().hex, verb=verb, text=text, generation=generation,
                            principal=actor.subject, capabilities=actor.capabilities,
                            transport=actor.transport_id, at=time.time())
    try:
        await ensure_loaded(authority, ref, live)
        with live.event_stream.lock:
            live.corrections.append(entry)
        await _flush(authority, ref, live)
    except (OSError, *STORE_FAILURES) as exc:
        with live.event_stream.lock:
            if entry in live.corrections:
                live.corrections.remove(entry)
        raise AuthorityRefusal('storage_unavailable') from exc
    except BaseException:
        with live.event_stream.lock:
            if entry in live.corrections:
                live.corrections.remove(entry)
        raise
    logger.info('Journaled accepted %s for session %s generation %s (%d chars)',
                verb, ref.session_id, generation, len(text))
    return entry


async def forget(authority, ref, live, entry):
    """Drop one never-delivered entry (a refusal after journalling): the ack never went out."""
    await ensure_loaded(authority, ref, live)
    with live.event_stream.lock:
        if entry not in live.corrections:
            return
    await _remove(authority, ref, live, (entry,))


async def _remove(authority, ref, live, removed):
    """Persist the journal without *removed* (by identity), then drop exactly those from memory.

    The snapshot and the swap both remove by identity, never by position: an entry appended
    while the write runs (a concurrent accept flushes after — ``corrections_write`` orders
    the two) is always in the durable copy by the time its own ack goes out. A failed write
    leaves the durable copy untouched for the next settlement to retry (consumed entries
    settle to removal again; requeued ones are admission-idempotent by request id)."""
    ids = {entry.id for entry in removed}
    async with live.corrections_write:
        with live.event_stream.lock:
            doc = _serialize([e for e in live.corrections if e.id not in ids])
            expected = live.corrections_doc
        committed = await asyncio.to_thread(_write_doc, authority, ref.session_id, expected, doc)
        with live.event_stream.lock:
            live.corrections[:] = [e for e in live.corrections if e.id not in ids]
            live.corrections_doc = committed


def mark_state(live, correction_id, state):
    """Record an entry's delivery state (caller holds or takes the stream lock)."""
    for entry in live.corrections:
        if entry.id == correction_id:
            entry.state = state
            return


def publish_accepted(authority, ref, live, entry):
    """The cross-client live frame for one accepted correction (durable in the replay ring)."""
    with live.event_stream.lock:
        live.event_stream.publish(ref.session_id, accepted_payload(entry), event_type='correction')


def accepted_payload(entry):
    return {'correction_id': entry.id, 'verb': entry.verb, 'text': entry.text,
            'execution_generation': entry.generation, 'status': 'accepted'}


def plan_settlement(authority, ref, live, generation):
    """Decide every journal entry's fate at the claim's settlement (in-memory, stream lock held).

    Entries of *generation* are consumed only when its agent's drain recorded the ticket;
    a latched entry whose agent was never built, an undrained buffer a Stop dropped, and
    entries of dead generations (a crash mid-settlement) all read undelivered and go back
    to the FIFO. The withdraw mirrors ``steer_transfers``: what a cached agent still
    buffers must not leak into the session's next turn, and each entry settles by its own
    verb's seam only (withdrawing a steer must never clear another redirect's buffer).
    """
    if not live.corrections:
        return []
    adopted_generation, agent = authority.adopted.get(ref.session_id, (None, None))
    owns_agent = agent is not None and adopted_generation == generation
    plan = []
    for entry in list(live.corrections):
        if entry.state == REQUEUED:
            plan.append((entry, False))  # already handed back; only removal may remain
            continue
        consumed = (entry.state == AGENT and entry.generation == generation and owns_agent
                    and getattr(agent, 'correction_consumed', lambda ticket: None)(entry.id) is True)
        if not consumed and entry.state == AGENT and owns_agent:
            withdraw = getattr(agent, 'withdraw_steer' if entry.verb == 'steer' else
                               'withdraw_redirect', None)
            if callable(withdraw):
                withdraw(entry.id)
        plan.append((entry, not consumed))
    return plan


async def settle(authority, ref, live, plan):
    """Apply a settlement plan: requeue the undelivered ones, drop the consumed ones."""
    from gateway.session_contract import Submission
    if not plan:
        return
    consumed, undelivered = [], []
    for entry, requeue in plan:
        (consumed if not requeue else undelivered).append(entry)
    for entry in undelivered:
        request_id = 'correction:' + entry.id
        try:
            receipt = await authority.submit(
                entry.actor(authority.profile_id),
                Submission(request_id=request_id, ref=ref, payload={'text': entry.text},
                           intent='queue'),
                queue_while_restarting=True)
            admission_id = getattr(receipt, 'admission_id', None)
        except AuthorityRefusal as refusal:
            # The words stay in the durable journal: nothing is lost, and the next
            # settlement retries (the request id makes the retry idempotent).
            logger.warning('Requeueing undelivered correction %s as the next prompt was '
                           'refused (%s); it stays journaled (session %s)',
                           entry.id, refusal.reason, ref.session_id)
            continue
        except Exception:
            logger.exception('Requeueing undelivered correction %s failed; it stays '
                             'journaled (session %s)', entry.id, ref.session_id)
            continue
        logger.info('Undelivered correction %s requeued as admission %s (session %s)',
                    entry.id, admission_id, ref.session_id)
        with live.event_stream.lock:
            live.event_stream.publish(ref.session_id, {
                **accepted_payload(entry), 'status': 'requeued', 'admission_id': admission_id,
            }, event_type='correction')
        consumed.append(entry)
    if consumed:
        try:
            await _remove(authority, ref, live, consumed)
        except Exception:
            # The durable copy keeps the entries; the next settlement re-plans them —
            # consumed ones settle to removal again, requeued ones are idempotent by
            # their admission request id. Never requeue a consumed one here.
            logger.exception('Dropping %d settled corrections from the journal failed '
                             '(session %s)', len(consumed), ref.session_id)
    _publish_pending(authority, ref)


def _publish_pending(authority, ref):
    publish = getattr(authority, '_publish_pending', None)
    if callable(publish):
        publish(ref)


async def settle_claim(authority, ref, live, generation):
    """The settlement hook: plan under the stream lock, then apply durably."""
    await ensure_loaded(authority, ref, live)
    with live.event_stream.lock:
        plan = plan_settlement(authority, ref, live, generation)
    if plan:
        await settle(authority, ref, live, plan)


async def inflight(authority, ref, live, handle):
    """The resume projection for a running turn's undelivered corrections, or None.

    Fills the shared ``InflightTurn`` contract's corrections fields only: canonical
    history already carries the turn's durable rows (the running prompt included), so
    ``user`` stays empty to avoid painting it twice, and the streamed partial assistant
    text is not buffered server-side — offsets are zeroed, arrival order in the list
    is the paint order.
    """
    if handle.execution_state != 'running':
        return None
    await ensure_loaded(authority, ref, live)
    with live.event_stream.lock:
        entries = [entry for entry in live.corrections
                   if entry.generation == handle.execution_generation
                   and entry.state in (AGENT, LATCHED)]
    if not entries:
        return None
    # ``correction_ids`` is parallel to ``corrections``: the ticket is the identity the
    # client dedupes a replayed ``accepted`` frame with (the attach watermark and this
    # journal read are two moments, so a correction accepted between them is in both).
    return {'assistant': '', 'user': '', 'streaming': True,
            'corrections': [entry.text for entry in entries],
            'correction_ids': [entry.id for entry in entries],
            'correction_offsets': [0] * len(entries)}
