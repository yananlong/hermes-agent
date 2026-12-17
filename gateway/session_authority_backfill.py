"""Boot backfills of the session authority: stamp this store's own profile onto pre-ownership NULL
rows (#94724) and list conversations compressed before write-time stamping under their surface again.

Both are idempotent and never overwrite a known value, so every start runs them.
"""

from __future__ import annotations

import logging

# The backfills ran under ``gateway.session_authority``'s logger before they moved here; their log
# channel is part of the boot output operators read, so the split keeps the original name.
logger = logging.getLogger("gateway.session_authority")


def backfill_legacy_session_owners(store):
    """Stamp this store's own profile onto pre-ownership NULL rows (#94724).

    The owner is the only writer while it holds the profile, so the offline REST backfill is
    refused for as long as it runs; doing it here is what migrates an upgraded install. Idempotent
    and never overwrites an owner, so every start runs it. A store outside the profile tree has
    no derivable owner and keeps NULL. *store* is the profile's storage interface handle.
    """
    from persistence_assembly import store_location
    stamp = store.sessions.store_owner()
    if not stamp:
        return 0
    try:
        stamped = store.sessions.backfill_session_owners(stamp=stamp)
    except Exception:
        logger.warning('Legacy session owner backfill failed for %s', store_location(store.scope),
                       exc_info=True)
        return 0
    if stamped:
        logger.info('Stamped %d legacy session row(s) with owner profile %r', stamped, stamp)
    return stamped


def backfill_compression_created_sources(store):
    """List conversations compressed before write-time stamping under their surface again: a chain
    root without a created_source takes its nearest stamped continuation's. Idempotent and never
    overwrites a known value, so every start runs it, like the owner backfill above."""
    from persistence_assembly import store_location
    try:
        stamped = store.lineage.stamp_legacy_compression_chains()
    except Exception:
        logger.warning('Compression created_source repair failed for %s',
                       store_location(store.scope), exc_info=True)
        return 0
    if stamped:
        logger.info('Stamped created_source on %d compressed session row(s)', stamped)
    return stamped
