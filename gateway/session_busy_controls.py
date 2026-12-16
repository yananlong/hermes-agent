"""Session-scoped busy preferences and controls of the existing execution only."""
import asyncio
import contextlib
import logging
from functools import partial
from pathlib import Path

from persistence.core.errors import AuthorityRefusal

logger = logging.getLogger(__name__)


def handlers(connection):
    return {
        'config.get': partial(busy_config, connection),
        'config.set': partial(busy_config, connection, write=True),
        'session.steer': partial(correct, connection, verb='steer'),
        'session.redirect': partial(correct, connection, verb='redirect'),
    }


def authorize(connection, ref, params, capability):
    connection.authority.authorize(connection.actor, ref, capability)
    # The contract's ``profile`` is nullable; null means this owner, as an omitted key does.
    if params.get('profile') is not None:
        from hermes_cli.profiles import profile_matches_home
        profile = params['profile']
        if not isinstance(profile, str):
            raise AuthorityRefusal('invalid_params')
        if profile and not profile_matches_home(profile, Path(connection.authority.profile_id)):
            raise AuthorityRefusal('profile_mismatch')


async def busy_config(connection, ref, params, *, write=False):
    if write and params.get('key') == 'model':
        # The legacy picker verb. On the owner a model pick is ``session.mutate`` operation=model
        # (revision-fenced, retry-idempotent, selection-guarded); a config write would bypass all
        # three. Refused before authorization or any read: nothing is written or deferred.
        raise AuthorityRefusal('use_session_mutation_model')
    allowed = {'session_id', 'profile', 'key'} | ({'value'} if write else set())
    if params.get('key') == 'verbose' and not set(params) - allowed and ref.session_id:
        return verbose_config(connection, ref, params, write)
    if params.get('key') == 'show_reasoning' and not set(params) - allowed and ref.session_id:
        return show_reasoning_config(connection, ref, params, write)
    if params.get('key') == 'service_tier' and write and not set(params) - allowed and ref.session_id:
        return service_tier_config(connection, ref, params)
    if params.get('key') == 'yolo' and not set(params) - allowed and ref.session_id:
        return await yolo_config(connection, ref, params, write)
    if (set(params) - allowed or not ref.session_id or params.get('key') != 'busy'
            or (write and params.get('value') not in ('interrupt', 'steer', 'queue'))):
        raise AuthorityRefusal('invalid_params')
    authorize(connection, ref, params, 'session:control' if write else 'session:read')
    authority = connection.authority
    live = authority.sessions[ref.session_id]
    if write:
        # UI negotiation is not a settings write and must not rebuild frozen
        # launch policy, toolsets, history, or the retained AIAgent.
        live.busy_input_mode = params['value']
    value = getattr(live, 'busy_input_mode', None)
    if value is None:
        from gateway.session_policy import policy_for_source
        policy = policy_for_source(authority.runner, live.source)
        # Main's TUI defaulted to ``queue`` (``ui-tui/src/app/useConfigSync.ts`` TUI_BUSY_DEFAULT): in a
        # full-screen composer the next prompt is authored while the agent streams, and an unintended
        # interrupt loses work. Only an explicit ``display.busy_input_mode`` overrides it; every other
        # surface keeps the framework default ``interrupt``.
        fallback = 'queue' if policy is not None and getattr(policy, 'source', None) == 'tui' else 'interrupt'
        display = (policy.config().get('display') or {}) if policy else {}
        value = (display.get('busy_input_mode') or fallback if policy else
                 authority.runner._effective_busy_input_mode(live.source))
        if value not in ('interrupt', 'steer', 'queue'):
            value = fallback
    return {'key': 'busy', 'value': value, 'scope': 'session'}


_VERBOSE_CYCLE = ('off', 'new', 'all', 'verbose')


def verbose_config(connection, ref, params, write):
    """Session-scoped /verbose: the tool-progress mode the next tool events of
    this session render with (read by TurnRunner), like busy never a settings write."""
    value = params.get('value')
    if write and value not in (*_VERBOSE_CYCLE, 'cycle'):
        raise AuthorityRefusal('invalid_params')
    authorize(connection, ref, params, 'session:control' if write else 'session:read')
    live = connection.authority.sessions[ref.session_id]
    current = getattr(live, 'tool_progress_mode', None) or 'all'
    if write:
        live.tool_progress_mode = current = (
            _VERBOSE_CYCLE[(_VERBOSE_CYCLE.index(current) + 1) % 4] if value == 'cycle' else value)
    return {'key': 'verbose', 'value': current, 'scope': 'session'}


def show_reasoning_config(connection, ref, params, write):
    """Session-scoped reasoning display (the classic CLI's ``/reasoning show|hide`` and verbose
    reasoning): whether a local-viewer turn of this session streams ``reasoning.delta``. Unset, it
    reports the launch default the turn uses. Never a settings write."""
    value = params.get('value')
    word = str(value).strip().lower()
    if write and word not in _YOLO_WORDS:
        raise AuthorityRefusal('invalid_params')
    authorize(connection, ref, params, 'session:control' if write else 'session:read')
    live = connection.authority.sessions[ref.session_id]
    if write:
        live.show_reasoning = _YOLO_WORDS[word]
    shown = getattr(live, 'show_reasoning', None)
    if shown is None:
        from gateway.local_viewer_events import launch_shows_reasoning
        from gateway.session_policy import policy_for_source
        shown = launch_shows_reasoning(policy_for_source(connection.authority.runner, live.source),
                                       connection.authority)
    return {'key': 'show_reasoning', 'value': '1' if shown is True else '0', 'scope': 'session'}


def service_tier_config(connection, ref, params):
    """Session-scoped ``/fast`` (the classic CLI's tier pick, ``normal`` clears to normal): the
    session's service-tier override the next turn's agent reads (``current_service_tier``), never a
    settings write. ``--global`` persistence stays the client's own config.yaml write."""
    from agent.fast_mode import parse_exact_service_tier
    try:
        tier = parse_exact_service_tier(params.get('value')) if isinstance(params.get('value'), str) else None
    except ValueError:
        tier = None
    if tier is None:
        raise AuthorityRefusal('invalid_params')
    authorize(connection, ref, params, 'session:control')
    live = connection.authority.sessions[ref.session_id]
    connection.authority.runner._set_session_service_tier_override(live.route, tier or None)
    from gateway.session_local import publish_local_session_info, service_tier_fast
    publish_local_session_info(
        connection.authority,
        ref,
        {'service_tier': tier or '', 'fast': service_tier_fast(connection.authority, ref, tier or '')},
    )
    return {'key': 'service_tier', 'value': tier or 'normal', 'scope': 'session'}


_YOLO_WORDS = {'1': True, 'on': True, 'true': True, '0': False, 'off': False, 'false': False}


async def yolo_config(connection, ref, params, write):
    """Session-scoped /yolo (TUI slash + Shift+Tab, Desktop toggle): this session's approval bypass,
    never HERMES_YOLO_MODE or approvals.mode. A ``--yolo`` launch is seeded first, so revoking it
    here is not re-enabled by the next turn's launch seeding. The write goes through the shared
    ``approval.yolo.toggle_session_yolo`` contract on the route's persisted copy
    (``SessionEntry.yolo``, restored by ``restore_gateway_yolo``), like the messaging
    ``/yolo``: persisted before the live flip, so an OFF here is not revived by the next turn."""
    value = params.get('value')
    if write and value is not None and str(value).strip().lower() not in _YOLO_WORDS:
        raise AuthorityRefusal('invalid_params')
    authorize(connection, ref, params, 'session:control' if write else 'session:read')
    from gateway.session_policy import policy_for_source
    from approval.gate import is_session_yolo_enabled
    from approval.yolo import restore_gateway_yolo, toggle_session_yolo
    live = connection.authority.sessions[ref.session_id]
    runner = connection.authority.runner
    policy = policy_for_source(runner, live.source)
    store = getattr(runner, 'session_store', None)
    entry = await runner.async_session_store.lookup_by_session_key(live.route) if store is not None else None
    restore_gateway_yolo(live.route, getattr(entry, 'yolo', None), launch=bool(policy is not None and policy.yolo))
    # After a restart only the persisted copy is set until the next turn re-arms it: still ON.
    persisted = getattr(entry, 'yolo', False) is True
    enabled = is_session_yolo_enabled(live.route) or persisted
    if write:
        persist = (lambda on: store.set_session_yolo(live.route, on)) if store is not None else None
        # Off the loop: the persist is a routing-store write (thread-safe), as in the messaging /yolo.
        enabled = await asyncio.to_thread(
            toggle_session_yolo, live.route, None if value is None else _YOLO_WORDS[str(value).strip().lower()],
            persisted=persisted, persist=persist)
    return {'key': 'yolo', 'value': '1' if enabled else '0', 'scope': 'session'}


def adopts_owner_agent(authority, ref):
    """The claimed turn runs an in-process owner agent, which adopt_agent hands latched steers to;
    a cron job or a managed worker has no steer seam, so a latch there would be acknowledged and lost."""
    from gateway.session_managed_worker import managed_policy
    from gateway.session_policy import policy_for_source
    try:
        policy = policy_for_source(authority.runner, authority.sessions[ref.session_id].source)
        return not (policy is not None and policy.source == 'cron') and managed_policy(authority, ref) is None
    except AuthorityRefusal:
        return False


def person_input_joined(authority, ref):
    """An accepted ``session.steer``/``session.redirect`` joined the running turn: its event no
    longer answers only a Hermes producer, so ``turn_origin()`` reads ``None`` for the rest of it."""
    from gateway.session_detached import running_key
    runner = authority.runner
    peek = getattr(runner, '_peek_session_state', None)
    state = peek(running_key(runner, authority.sessions[ref.session_id].route, ref.session_id)) if peek else None
    running = state.turn.running_event() if state is not None else None
    if running is not None:
        running.clear_turn_origin()


def _is_user_run_child(child):
    """Whether *child* is a worker of the user's own run.

    ``_active_children`` also carries the parent's background review fork and its plugin session
    forks (``agent/background_review.py::_track_review_fork``, ``agent/plugin_session_fork.py``):
    both are ``build_cache_parity_fork`` agents, tagged ``_prompt_cache_fork_tag``, and neither
    runs the user's task — a correction steered into one is the user's words applied to somebody
    else's prompt. A delegated child (``agent/subagents/spawn.py``) never carries the tag.
    """
    return not getattr(child, '_prompt_cache_fork_tag', None)


def _still_accepts_steer(child):
    """Whether *child* still takes a steer (True when nothing tracks it).

    A child that reached its final drain has closed acceptance
    (``_close_subagent_steering``) while ``cleanup`` has not yet detached it from
    ``_active_children``. Its registry record is already gone by then, so the closure is
    read off the agent too: queueing there would be counted as accepted and never read.

    The record is read before the mark: the mark is set before the record is dropped, so
    a record that says the child is open guarantees the mark was not set yet.
    """
    from agent.subagents import registry
    acceptance = registry.steer_acceptance(child)
    if acceptance is not None:
        return acceptance
    return not getattr(child, '_steer_closed', False)


def steer_active_children(agent, text, *, ticket=None):
    """Queue *text* into every live child of *agent*; returns how many accepted it.

    A parent blocked inside ``delegate_task`` drains its own steer buffer only after the tool
    returns — i.e. after the child finishes — so a correction that lands on the parent alone sits
    unread for the whole delegation. Every steer entry point serves the same words to the same
    run, so they all fan them out through this one body: the platform busy path
    (``gateway/run_busy.py::_steer_running_agent``), ``session.steer``/``session.redirect``,
    ``prompt.steer_queued``, the TUI's ``/steer`` and ``POST /v1/runs/{id}/steer``. Children are
    the parent's own ``_active_children``, the snapshot ``interrupt()`` fans out to. This is a
    steer only, never an abort: a correction must not stop the work it corrects.

    ``ticket`` names the parent's own ticket for *text* (a journaled correction, a queued-prompt
    transfer): a fan-out that reached the run settles it as delivered, so a parent whose turn
    ends before its own next drain cannot make the settlement run the same words a second time.
    """
    children = getattr(agent, '_active_children', None)
    if not isinstance(children, (list, tuple, set)) or not children:
        return 0
    lock = getattr(agent, '_active_children_lock', None)
    try:
        with lock if lock is not None else contextlib.nullcontext():
            snapshot = list(children)
    except Exception as exc:  # health: allow BLE001 -- a broken lock is no reason to fail an already accepted, journaled steer
        # The steer is already accepted and journaled: raising here would answer the client an
        # error whose resend duplicates the correction. The platform copy returns 0 the same way.
        logger.warning('Could not snapshot the active subagents to steer: %s', exc)
        return 0
    accepted = 0
    for child in snapshot:
        steer = getattr(child, 'steer', None)
        if not callable(steer) or not _is_user_run_child(child) or not _still_accepts_steer(child):
            continue
        try:
            accepted += bool(steer(text))
        except Exception as exc:  # health: allow BLE001 -- one child's steered model call can raise anything; its sibling must still receive the correction
            logger.warning('Steer into subagent %r failed: %s', getattr(child, '_delegate_id', child), exc)
    if accepted and ticket is not None:
        forwarded = getattr(agent, 'correction_forwarded', None)
        if callable(forwarded):
            forwarded(ticket)
    return accepted


async def correct(connection, ref, params, *, verb):
    if (set(params) - {'session_id', 'profile', 'text', 'execution_generation', 'voice_aside'}
            or not isinstance(params.get('text'), str) or not params['text'].strip()
            or type(params.get('execution_generation')) is not int):
        raise AuthorityRefusal('invalid_params')
    from agent.voice_turn_route import parse_voice_aside
    try:
        voice = parse_voice_aside(params.get('voice_aside'))  # said aloud, per the client that heard it
    except ValueError:
        raise AuthorityRefusal('invalid_params') from None
    spoken = {'voice': voice} if voice else {}
    authorize(connection, ref, params, 'session:control')
    # TUI-26: text typed during a running turn in Ink's interrupt/steer busy modes arrives here, not
    # at prompt.submit. A bare stop phrase in a LOCAL voice chat ends the chat and reaches no agent,
    # whatever generation is running.
    voice_stop = getattr(connection, '_typed_voice_stop', None)
    if voice_stop is not None and await voice_stop(ref, params):
        return {'voice_stopped': True}
    authority = connection.authority
    generation = params['execution_generation']
    live = authority.sessions[ref.session_id]
    # The durable journal write happens BEFORE any acceptance leaves this owner: an accepted
    # correction that only lived in the agent's buffer was lost to a Stop/restart before the
    # loop's next iteration and invisible to a reconnect. A store failure refuses the RPC
    # (storage_unavailable) — the client re-admits the text as its own next prompt — so no ack
    # ever goes out without durability (gateway.session_corrections).
    from gateway import session_corrections
    entry = await session_corrections.accept(
        authority, ref, live, verb=verb, text=params['text'], generation=generation,
        actor=connection.actor)

    def apply():
        # Managed workers have a separate control channel, not a cached owner
        # agent. Refuse explicitly instead of acknowledging undeliverable text.
        if ref.session_id in getattr(authority, '_managed_workers', {}):
            raise AuthorityRefusal('unsupported_control')
        # Accepted for this exact claim before its turn built an agent: steer_agent latches it for
        # the agent this generation adopts, never a later one. The latch carries the journal's
        # ticket, so the claim's settlement settles exactly this entry.
        agent, latched = authority.steer_agent(
            ref, generation, (entry.id, entry.text) if verb == 'steer' else None, voice)
        if latched:
            from gateway.session_corrections import LATCHED, mark_state
            mark_state(live, entry.id, LATCHED)
            person_input_joined(authority, ref)
            session_corrections.publish_accepted(authority, ref, live, entry)
            return 'accepted'
        # A claim can outlive the agent that carried it (a reaped turn the client still believes is
        # running), and a redirect in the build window has no agent to queue behind. Nothing live can
        # take the text, so answer 'rejected' — the wire contract's "not corrected, queue it as the
        # next prompt" (desktop SessionRedirectResponse, tui_gateway's idle-steer reply). Raising here
        # made clients discard the message (#141644). ``delivered: False`` is the confirmation a
        # client may re-admit on: the live-agent 'rejected' below can follow delivery.
        if agent is None:
            return 'no_agent'
        method = getattr(agent, verb, None)
        if not callable(method):
            raise AuthorityRefusal('execution_not_ready')
        accepted = method(entry.text, ticket=entry.id, **spoken)
        if accepted:
            # The parent cannot read its own buffer while it sits inside ``delegate_task``: the
            # children are the run. Fan the words out to them as well, settling this entry's ticket
            # as delivered if they take it (see steer_active_children).
            steer_active_children(agent, entry.text, ticket=entry.id)
            person_input_joined(authority, ref)
            # The cross-client live frame: every attached viewer learns the words now, not
            # only on the next resume (the submitting client dedupes by correction_id).
            session_corrections.publish_accepted(authority, ref, live, entry)
            return 'accepted'
        # A live agent answering False may already hold the text (a Codex steer whose ACK
        # timed out): settle as refused, never as a prompt the client re-sends.
        return 'refused'

    try:
        outcome = await authority.with_running_generation_async(ref.session_id, generation, apply)
    except BaseException:
        # Never delivered, never acknowledged: the journal entry goes again.
        await session_corrections.forget(authority, ref, live, entry)
        raise
    if outcome != 'accepted':
        await session_corrections.forget(authority, ref, live, entry)
        reply = {'status': 'rejected', 'text': params['text'], 'execution_generation': generation,
                 'authority_epoch': authority.epoch}
        if outcome == 'no_agent':
            reply['delivered'] = False
        return reply
    return {'status': ({'steer': 'queued', 'redirect': 'redirected'}[verb]),
            'text': params['text'], 'execution_generation': generation,
            'authority_epoch': authority.epoch, 'correction_id': entry.id}
