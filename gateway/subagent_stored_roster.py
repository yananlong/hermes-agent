"""A parent conversation's stored delegate children: the ``stored`` rows of ``subagent.list``.

``subagent.list`` is otherwise live-registry-only, so a parent reopened after a restart (or a
renderer reload) could still READ any child it could name — ``session.transcript`` with
``subagent_id`` resolves a finished child by its stamped marker — but could no longer ENUMERATE
the children it had already run. This roster is that enumeration, built from the same durable
markers the child transcript read trusts: ``store.lineage.delegate_descendant_ids(parent)`` walks
the conversation's marked delegate descendants (nested children and every child's compression
segments included), each row groups back to ONE child by its ``_subagent_id``
(``agent/subagents/sessions.py``), and a rotated child appears once, at its current segment — the
same segment the authorized transcript read opens.

Every read stays inside the one store it was handed: the owning authority's own handle on the
canonical transport, the session's profile scope on the legacy sidecar. No other profile's rows
can enter a roster. A child still in the live registry is never repeated here; the handlers drop
those ids so the live row (steer, tools, ``accepting_steer``) stays the single live view.
"""
#: Rows per roster: newest first, so a long-lived parent's recent children stay reachable.
ROSTER_LIMIT = 20
#: The delegation ledger's terminal run outcomes (``SubagentStatus``'s terminal vocabulary).
_TERMINAL_OUTCOMES = frozenset({'completed', 'failed', 'error', 'timeout', 'interrupted'})


def stored_child_rows(store, parent_session_id, *, limit=ROSTER_LIMIT):
    """The delegate children recorded below *parent_session_id*, newest first, at most *limit*.

    One row per child (its compression segments collapse onto the current one), carrying its
    identity and outcome — never transcript content. ``[]`` for a conversation without stored
    children, and for a delegate's own roster (a subagent never claims its parent's children).
    """
    rows = _descendant_rows(store, parent_session_id)
    if not rows:
        return []
    from agent.subagents.sessions import SUBAGENT_ID_KEY

    owner_of, segments_of = {}, {}
    for sid, row in rows.items():
        sub = row.model_config.get(SUBAGENT_ID_KEY)
        if isinstance(sub, str) and sub:
            owner_of[sid] = sub
            segments_of.setdefault(sub, []).append(sid)
    children = {sub: _chain_ends(store, rows, segments) for sub, segments in segments_of.items()}
    nesting = _nesting(owner_of, children)
    newest = sorted(children, key=lambda sub: (children[sub][0].started_at, sub), reverse=True)
    return [_child_row(children, nesting, sub, document)
            for sub, document in zip(newest[:limit], _ledger_documents(store, newest[:limit]))]


def _descendant_rows(store, parent_session_id):
    """``{session id: row}`` of the conversation's marked delegate descendants and their
    compression segments; rows the store cannot serve are absent."""
    descendants = store.lineage.delegate_descendant_ids(parent_session_id)
    return {sid: row for sid in descendants if (row := store.sessions.get(sid)) is not None}


def _chain_ends(store, rows, segments):
    """``(root, tip)`` of one child's segments: the oldest segment that is not a compression
    continuation of another one, and the newest segment no segment continues — the same tip
    ``stored_child_session`` resolves, computed here over the rows the walk already returned.
    Either can be missing only where two children drew the same random id or rows are damaged;
    the newest remaining segment then stands in for it."""
    ids = set(segments)
    continued, continuations = set(), set()
    for sid in segments:
        row = rows[sid]
        if row.parent_session_id in ids and store.lineage.is_compression_child(row):
            continuations.add(sid)
            continued.add(row.parent_session_id)
    ordered = sorted(segments, key=lambda sid: (rows[sid].started_at, sid), reverse=True)
    root = next((sid for sid in ordered if sid not in continuations), None)
    tip = next((sid for sid in ordered if sid not in continued), None)
    stand_in = ordered[0]
    return rows[root or stand_in], rows[tip or stand_in]


def _nesting(owner_of, children):
    """``{subagent_id: (parent subagent id, depth)}``. A child's root carries the session it was
    delegated from; when that session is itself a stored child the child nests below it (parent
    ``_subagent_id``, depth one more), else it hangs directly off the conversation (depth 0, the
    live roster's convention). A damaged marker chain that loops keeps the depth it reached."""
    parent_of = {}
    for sub, (root, _tip) in children.items():
        delegator = root.model_config.get('_delegate_from')
        parent_of[sub] = owner_of.get(delegator) if isinstance(delegator, str) else None
    nesting = {}
    for sub in children:
        depth, seen, current = 0, {sub}, sub
        while (parent := parent_of.get(current)) is not None:
            if parent in seen:
                break
            seen.add(parent)
            depth += 1
            current = parent
        nesting[sub] = (parent_of[sub], depth)
    return nesting


def _ledger_documents(store, subagent_ids):
    """The delegation ledger's record of each child — its goal, model and run outcome — where it
    has one (``resumable.py`` writes it best-effort, so a missing row only costs enrichment)."""
    documents = []
    for sub in subagent_ids:
        record = store.coordination.get_subagent(subagent_id=sub)
        documents.append(record.document if record is not None else {})
    return documents


def _child_row(children, nesting, sub, document):
    """One wire row: identity, nesting, label and outcome of a stored child. The label is the
    ledger's goal, else the stored session's own title/display name; the outcome is the ledger's
    terminal run status, else what the stored segment can say (an ended session completed)."""
    root, tip = children[sub]
    parent, depth = nesting[sub]
    goal = _text(document.get('goal')) or _text(tip.title) or _text(tip.display_name)
    outcome = document.get('outcome')
    return {
        'subagent_id': sub,
        'child_session_id': str(tip.session_id),
        'parent_id': parent,
        'depth': depth,
        'goal': goal,
        'delegation_id': _text(document.get('delegation_id')),
        'model': _text(document.get('model')) or _text(tip.model),
        'route': document.get('route') if isinstance(document.get('route'), dict) else None,
        'started_at': root.started_at,
        'ended_at': tip.ended_at,
        'status': outcome if outcome in _TERMINAL_OUTCOMES else ('completed' if tip.ended_at is not None else 'running'),
    }


def _text(value):
    return value if isinstance(value, str) and value else None
