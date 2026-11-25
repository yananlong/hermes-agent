"""A local row that holds the canonical "Bot Chat" title but no native open can ever adopt does not
refuse every Bot Chat delivery for good (#141243, #143715).

A crash or reconnect can leave a CLI/TUI/Desktop row titled "Bot Chat" with a route column but no
local binding; another profile or (outside Desktop) another login may have stamped it.
``adopt_legacy_session`` refuses such a row for every caller, so a cron ``deliver: bot-chat``
failed ``not_found`` on every beat. The door now moves it aside, as it
does an API or messaging row, and mints the profile's local Bot Chat; adoptable history stays put.
"""
from pathlib import Path
from types import SimpleNamespace

import pytest

from persistence.core.errors import AuthorityRefusal
from persistence_assembly import open_persistence, profile_scope

from tests.fixtures.storage_holder import raw_holder
from tests.fixtures.storage_read import session_row
from tests.fixtures.storage_seed import seed_messages, seed_session
from tests.gateway import test_peer_dm_bot_chat_headless as _headless_gateway

# The headless gateway fixture: one real authority over a store in a temp HERMES_HOME.
headless = _headless_gateway.headless
_local_owner = _headless_gateway._local_owner


def _squatter(db, sid, *, column, value, source='tui'):
    seed_session(db, sid, source, title='Bot Chat')
    if column:
        raw_holder(db)._execute_write(lambda conn: conn.execute(f'UPDATE sessions SET {column}=? WHERE id=?', (value, sid)))
    return sid


def _session_ids(db):
    with raw_holder(db)._read_ctx() as conn:
        return [row[0] for row in conn.execute('SELECT id FROM sessions')]


async def _deliver(authority, key, connection=None):
    from gateway.session_authorities import served_profile_name
    from gateway.session_bot import deliver
    from persistence_assembly import store_location
    from bots.live_delivery import _bot_chat_tip
    home = Path(store_location(authority.persistence.scope)).parent.resolve()
    # The cron producer's door: ``bot_relay.deliver`` on a local interactive connection, no author,
    # pinned to the Bot Chat it discovered first (``find_canonical_live_owner``).
    pinned = _bot_chat_tip(home)
    return await deliver(connection or _local_owner(authority), dict(id=key * 32, profile=served_profile_name(home),
                                                       message='cron beat', **({'session_id': pinned} if pinned else {})))


@pytest.mark.parametrize('column, value', [
    ('session_key', 'agent:main:tui:dm:stale'),   # route left by a crash, never bound
    ('profile_name', 'another-profile'),          # stamped by another profile
])
@pytest.mark.asyncio
async def test_an_unadoptable_local_bot_chat_is_moved_aside_and_the_delivery_lands(headless, column, value):
    from tests.waiting import async_wait_until
    db = headless.authority.persistence
    old = _squatter(db, '20261018_071332_c8e3e4', column=column, value=value)
    first = await _deliver(headless.authority, 'a')  # pinned to the squatter: the beat still lands
    new = first['session_id']
    assert new != old and str(session_row(db, new)['chat_id']).startswith('local-'), first
    assert db.sessions.get_by_title('Bot Chat').session_id == new
    assert session_row(db, old)['title'] == f'Bot Chat (tui {old})', 'the old row keeps its id under a visible name'
    # Every later beat finds the minted chat by title: no further move, no second Bot Chat.
    second = await _deliver(headless.authority, 'b')
    assert second['session_id'] == new
    await async_wait_until(lambda: len(headless.executed) == 2, timeout=10, interval=.05)
    assert [sid for sid, _, _ in headless.executed] == [new, new]
    assert len(_session_ids(db)) == 2


@pytest.mark.parametrize('source, stamp, route', [
    ('tui', 'github:alice', None),
    ('tui', 'nous:alice@example.com', None),
    ('cli', 'basic:alice', 'agent:main:tui:dm:stale'),  # owner login, but a stale route prevents adoption
    ('tui', 'github:alice', 'agent:main:tui:dm:stale'),  # a crash's route column, never bound
    ('tui', 'uid:1001', None),                           # another OS user, not this host's identity
    ('desktop', 'auth:v1:["basic","","alice"]', 'agent:main:tui:dm:stale'),  # a subject, but routed
    ('desktop', 'basic:alice', 'agent:main:tui:dm:stale'),  # an owner label is no foreign login: routed, moved
    ('tui', 'auth:v1:["local","","uid:1001"]', None),     # another OS user's subject
    ('tui', 'auth:v1:["github","","alice"]', None),       # a subject no registered login names
    ('desktop', 'auth:v1:["local","","uid:1001"]', None), # a subject is no Desktop login label
])
@pytest.mark.asyncio
async def test_an_unadoptable_stamped_bot_chat_is_moved_aside_and_the_delivery_lands(
        headless, monkeypatch, source, stamp, route):
    # Foreign stamps (a label outside Desktop, any ``auth:v1`` subject the owner does not own) and
    # stale routes are unadoptable. An owner's login label alone does not make a row foreign, but a
    # crash's route column still prevents adoption (Desktop too).
    # No caller can adopt these rows, so they held the title and refused every
    # delivery for good (#143715). Moving one keeps its id, stamp and messages.
    from tests.waiting import async_wait_until
    import gateway.session_worker_reservation as reservation
    monkeypatch.setattr(reservation, 'owner_worker_subject', lambda: 'uid:1000')  # the fixture's native subject
    db = headless.authority.persistence
    old = _squatter(db, '20260924_173840_909979', column='user_id', value=stamp, source=source)
    if route:
        raw_holder(db)._execute_write(lambda conn: conn.execute('UPDATE sessions SET session_key=? WHERE id=?', (route, old)))
    seed_messages(db, old, {'role': 'user', 'content': 'earlier'})
    first = await _deliver(headless.authority, 'd')
    new = first['session_id']
    assert new != old and str(session_row(db, new)['chat_id']).startswith('local-'), first
    assert db.sessions.get_by_title('Bot Chat').session_id == new
    moved = session_row(db, old)
    assert (moved['title'], moved['user_id'], moved['message_count']) == (f'Bot Chat ({source} {old})', stamp, 1)
    second = await _deliver(headless.authority, 'e')
    assert second['session_id'] == new
    await async_wait_until(lambda: len(headless.executed) == 2, timeout=10, interval=.05)
    assert [sid for sid, _, _ in headless.executed] == [new, new]
    assert len(_session_ids(db)) == 2


@pytest.mark.asyncio
async def test_a_desktop_bot_chat_a_login_stamped_is_never_moved_aside(headless):
    # A served login's own Desktop row stays that login's (#140183): refused, never renamed.
    db = headless.authority.persistence
    old = _squatter(db, 'desktop_bot_chat', column='user_id', value='github:alice', source='desktop')
    seed_messages(db, old, {'role': 'user', 'content': 'earlier'})
    with pytest.raises(AuthorityRefusal) as refused:
        await _deliver(headless.authority, 'f')
    assert refused.value.reason == 'not_found'
    assert db.sessions.get_by_title('Bot Chat').session_id == old and len(_session_ids(db)) == 1


@pytest.mark.parametrize('stamp', [None, 'uid:1000'])
@pytest.mark.asyncio
async def test_kept_local_bot_chat_history_is_adopted_in_place(headless, monkeypatch, stamp):
    # A plain pre-upgrade TUI Bot Chat, or one stamped with the host's own OS identity (the subject
    # a same-user native ticket carries, ``owner_worker_subject``), is adopted in place with its
    # history: the bot's forever-chat keeps its context instead of restarting empty.
    import gateway.session_worker_reservation as reservation
    monkeypatch.setattr(reservation, 'owner_worker_subject', lambda: 'uid:1000')  # the fixture's native subject
    db = headless.authority.persistence
    old = _squatter(db, 'tui_bot_chat', column='user_id' if stamp else None, value=stamp)
    seed_messages(db, old, {'role': 'user', 'content': 'earlier'})
    record = await _deliver(headless.authority, 'c')
    assert record['session_id'] == old and session_row(db, old)['chat_id'] == old
    assert db.sessions.get_by_title('Bot Chat').session_id == old and len(_session_ids(db)) == 1


@pytest.mark.asyncio
async def test_a_bot_chat_stamped_with_a_forwarded_login_subject_is_never_moved_aside(headless, monkeypatch):
    # A structured login subject is the machine owner (the Webapp is single-user), so the owner's
    # delivery adopts the row in place with its history, never moving it aside.
    import gateway.session_worker_reservation as reservation
    monkeypatch.setattr(reservation, 'owner_worker_subject', lambda: 'uid:1000')  # the fixture's native subject
    db = headless.authority.persistence
    old = _squatter(db, 'tui_bot_chat', column='user_id', value='auth:v1:["basic","","alice"]')
    seed_messages(db, old, {'role': 'user', 'content': 'earlier'})
    record = await _deliver(headless.authority, 'f')
    assert record['session_id'] == old
    assert db.sessions.get_by_title('Bot Chat').session_id == old and len(_session_ids(db)) == 1


_LINKED_FLAGS = [
    ('codex', 'codex_linked_thread', 'codex_thread_id', 'native-thread'),
    ('claude', 'claude_linked_thread', 'claude_session_id', '0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d'),
    ('mistral', 'mistral_linked_thread', 'mistral_session_id', '2c3d4e5f-6a7b-4c8d-9e0f-1a2b3c4d5e6f'),
]


@pytest.fixture
def plain_authority(tmp_path):
    """A store-backed authority stub: these predicates read the row, not the gateway.

    Kept off the ``headless`` fixture on purpose — that one boots a real gateway authority, and the
    file's per-test cost is dominated by it.
    """
    handle = open_persistence(profile_scope(home=tmp_path))
    try:
        yield SimpleNamespace(persistence=handle)
    finally:
        handle.close()


@pytest.mark.parametrize('kind, flag, id_key, native_id', _LINKED_FLAGS,
                         ids=[row[0] for row in _LINKED_FLAGS])
def test_a_linked_row_is_never_the_canonical_bot_chat(plain_authority, kind, flag, id_key, native_id):
    """Every native pointer is excluded, not just Codex's (the four Bot Chat decisions).

    ``bot_chat_row`` (migration), ``_row_follows_profile`` (TUI agent factory), ``bot_chat_tip``
    (api_server Bot Chat lane), ``_canonical_session_row`` (TUI profiles) and the cron producer's
    ``_bot_chat_tip`` each asked the Codex-only predicate, so a linked Claude/Mistral row was still
    adopted as the canonical Bot Chat, followed the member profile's model, and answered as the
    Bot Chat tip. ``displaceable_bot_chat`` is the delivery's own answer for such a row.
    """
    from gateway.platforms.api_server_bot_chat import bot_chat_tip
    from gateway.session_bot import displaceable_bot_chat
    from gateway.session_local_migration import bot_chat_row
    from tools.bot_live_delivery import _bot_chat_tip
    from tui_gateway.agent_factory import _row_follows_profile
    from tui_gateway.methods_profiles import _canonical_session_row

    authority = plain_authority
    db = authority.persistence
    old = _squatter(db, f'linked_{kind}_bot_title', column=None, value=None, source='desktop')
    db.sessions.patch_model_config(old, {flag: True, id_key: native_id, 'follow_profile_config': True})
    seed_messages(db, old, {'role': 'user', 'content': f'native history stays attached to {kind}'})
    linked = db.sessions.get(old)

    assert bot_chat_row(linked) is False
    assert _row_follows_profile(linked.as_session_row()) is False
    assert bot_chat_tip(authority, old) is None
    assert _canonical_session_row(db, db.scope.profile_dir) is None
    assert _bot_chat_tip(Path(db.scope.profile_dir).resolve()) is None
    assert displaceable_bot_chat(authority, linked) == old


@pytest.mark.asyncio
async def test_a_linked_title_is_preserved_and_the_delivery_lands(headless):
    """The delivery moves the linked row aside instead of renaming over it or refusing for good."""
    from tests.fixtures.storage_read import transcript_rows
    from tests.waiting import async_wait_until
    from tui_gateway.agent_factory import _row_follows_profile
    from tui_gateway.methods_profiles import _canonical_session_row

    authority = headless.authority
    db = authority.persistence
    _kind, flag, id_key, native_id = _LINKED_FLAGS[0]
    old = _squatter(db, 'linked_codex_bot_title', column=None, value=None, source='desktop')
    db.sessions.patch_model_config(old, {flag: True, id_key: native_id, 'follow_profile_config': True})
    seed_messages(db, old, {'role': 'user', 'content': 'native history stays attached to Codex'})
    linked = db.sessions.get(old)
    assert _row_follows_profile(linked.as_session_row()) is False
    assert _canonical_session_row(db, db.scope.profile_dir) is None

    delivery = await _deliver(authority, '7')
    new = delivery['session_id']
    assert new != old and str(db.sessions.get(new).chat_id).startswith('local-')
    assert db.sessions.get_by_title('Bot Chat').session_id == new
    moved = db.sessions.get(old)
    assert moved.title == f'Bot Chat (desktop {old})'
    assert db.sessions.get_model_config_value(old, id_key) == native_id
    assert [message['content'] for message in transcript_rows(db, old)] == [
        'native history stays attached to Codex',
    ]
    await async_wait_until(lambda: len(headless.executed) == 1, timeout=10, interval=.05)
    assert [sid for sid, _, _ in headless.executed] == [new]


def _lineage(db, root_stamp, tip_stamp, tip_column=None, tip_value=None):
    # A compressed old local Bot Chat: the root holds the title, the delivery adopts the tip.
    seed_session(db, 'bot_chat_root', 'tui', user_id=root_stamp, title='Bot Chat')
    seed_messages(db, 'bot_chat_root', {'role': 'user', 'content': 'earlier'})
    db.sessions.end('bot_chat_root', 'compression')
    seed_session(db, 'bot_chat_tip', 'tui', user_id=tip_stamp, parent_session_id='bot_chat_root')
    seed_messages(db, 'bot_chat_tip', {'role': 'user', 'content': 'later'})
    if tip_column:
        raw_holder(db)._execute_write(lambda conn: conn.execute(f'UPDATE sessions SET {tip_column}=? WHERE id=?',
                                                    (tip_value, 'bot_chat_tip')))
    assert db.lineage.tip('bot_chat_root') == 'bot_chat_tip'


@pytest.mark.parametrize('root_stamp, tip_stamp, tip_column, tip_value', [
    ('basic:alice', 'basic:alice', 'session_key', 'agent:main:tui:dm:stale'),  # a crash-routed tip
    ('basic:alice', 'uid:1001', None, None),                                  # another user's tip
    ('basic:alice', 'basic:alice', 'profile_name', 'another-profile'),         # another profile's tip
    (None, 'basic:alice', 'session_key', 'agent:main:tui:dm:stale'),           # an unstamped root
])
@pytest.mark.asyncio
async def test_a_lineage_whose_tip_nobody_can_adopt_is_moved_aside(
        headless, monkeypatch, root_stamp, tip_stamp, tip_column, tip_value):
    # The delivery adopts the tip, never the root, so a root the owner could open does not keep a
    # lineage whose tip no open can adopt: that title would refuse every delivery for good.
    import gateway.session_worker_reservation as reservation
    monkeypatch.setattr(reservation, 'owner_worker_subject', lambda: 'uid:1000')  # the fixture's native subject
    db = headless.authority.persistence
    _lineage(db, root_stamp, tip_stamp, tip_column, tip_value)
    first = await _deliver(headless.authority, '1')
    new = first['session_id']
    assert new not in ('bot_chat_root', 'bot_chat_tip') and str(session_row(db, new)['chat_id']).startswith('local-')
    assert db.sessions.get_by_title('Bot Chat').session_id == new
    assert session_row(db, 'bot_chat_root')['title'] == 'Bot Chat (tui bot_chat_root)'
    assert (await _deliver(headless.authority, '2'))['session_id'] == new


@pytest.mark.asyncio
async def test_a_lineage_whose_tip_the_owner_adopts_stays_in_place(headless, monkeypatch):
    # The converse, a guard against moving too much (main moved this lineage aside): another user's
    # root above the owner's own tip is the owner's chat; the delivery adopts the tip.
    import gateway.session_worker_reservation as reservation
    monkeypatch.setattr(reservation, 'owner_worker_subject', lambda: 'uid:1000')  # the fixture's native subject
    db = headless.authority.persistence
    _lineage(db, 'uid:1001', 'basic:alice')
    record = await _deliver(headless.authority, '3')
    assert record['session_id'] == 'bot_chat_tip'
    assert db.sessions.get_by_title('Bot Chat').session_id == 'bot_chat_root'
    assert len(_session_ids(db)) == 2


@pytest.mark.parametrize('source, created, stamp, login', [
    ('tui', 'desktop', 'nous:acct', 'auth:v1:["basic","","admin"]'),  # a Webapp login, as #147377 reproduced
    ('tui', 'tui', 'nous:acct', 'uid:1000'),                          # native Desktop
])
@pytest.mark.asyncio
async def test_the_owners_bot_chat_open_moves_an_unadoptable_row_aside(headless, monkeypatch, source, created, stamp, login):
    # Desktop/Webapp open: ``session.list title`` then ``session.create title``. The lookup answered
    # ``not_found`` and the client fails closed, so only a delivery could ever replace the row.
    from tests.gateway.test_peer_dm_bot_chat_headless import _rpc
    import gateway.session_worker_reservation as reservation
    monkeypatch.setattr(reservation, 'owner_worker_subject', lambda: 'uid:1000')
    db = headless.authority.persistence
    old = _squatter(db, 'old_bot_chat', column='user_id', value=stamp, source=source)
    raw_holder(db)._execute_write(lambda conn: conn.execute('UPDATE sessions SET created_source=? WHERE id=?', (created, old)))
    seed_messages(db, old, {'role': 'user', 'content': 'earlier'})
    owner = _local_owner(headless.authority, login)
    try:
        assert (await _rpc(owner, 'session.list', title='Bot Chat', include_hidden=True))['sessions'] == []
        await _rpc(owner, 'session.create', title='Bot Chat', hidden=True)
        new = db.sessions.get_by_title('Bot Chat').session_id
        assert new != old and str(session_row(db, new)['chat_id']).startswith('local-')
        moved = session_row(db, old)
        assert (moved['title'], moved['user_id'], moved['message_count']) == (f'Bot Chat ({source} {old})', stamp, 1)
        listed = await _rpc(owner, 'session.list', title='Bot Chat', include_hidden=True)
        assert [row['session_id'] for row in listed['sessions']] == [new]
    finally:
        await owner.close()


@pytest.mark.asyncio
async def test_the_owners_bot_chat_open_keeps_a_desktop_row_a_login_stamped(headless):
    # #140183: a foreign login's Desktop chat is never moved aside; the lookup still refuses it.
    db = headless.authority.persistence
    old = _squatter(db, 'desktop_bot_chat', column='user_id', value='github:alice', source='desktop')
    owner = _local_owner(headless.authority)
    try:
        for method in ('session.list', 'session.create'):
            reply = await owner.dispatch({'id': 1, 'method': method, 'params': {'title': 'Bot Chat', 'include_hidden': True}
                                          if method == 'session.list' else {'title': 'Bot Chat', 'hidden': True}})
            assert reply['error']['message'] == 'not_found', (method, reply)
        assert db.sessions.get_by_title('Bot Chat').session_id == old and len(_session_ids(db)) == 1
    finally:
        await owner.close()


@pytest.mark.asyncio
async def test_a_refused_bot_chat_create_leaves_the_unadoptable_holder_in_place(headless, monkeypatch):
    # The replacement is validated before the holder moves: a refused create renames nothing.
    import gateway.session_worker_reservation as reservation
    monkeypatch.setattr(reservation, 'owner_worker_subject', lambda: 'uid:1000')
    db = headless.authority.persistence
    old = _squatter(db, 'old_bot_chat', column='user_id', value='nous:acct')
    owner = _local_owner(headless.authority)
    try:
        reply = await owner.dispatch({'id': 1, 'method': 'session.create', 'params': {
            'title': 'Bot Chat', 'hidden': True, 'cwd': '/nonexistent/stale-workspace'}})
        assert reply['error']['message'] == 'invalid_params', reply
        assert db.sessions.get_by_title('Bot Chat').session_id == old and len(_session_ids(db)) == 1
        assert session_row(db, old)['title'] == 'Bot Chat'
    finally:
        await owner.close()
