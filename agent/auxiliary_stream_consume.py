"""Consuming an auxiliary chat stream: a withdrawal resets, anything else accumulates.

Both auxiliary aggregators route every frame through :func:`consume_aux_stream_frame`, so the
provider's versioned withdrawal (:mod:`agent.stream_reset`) is honoured on the synchronous wire
and the asynchronous one alike. A consumer that fed the withdrawal chunk instead would keep the
withdrawn attempt ahead of the restated one.
"""

from __future__ import annotations

from typing import Any

from agent.stream_reset import reset_aux_stream_attempt


def consume_aux_stream_frame(accumulator: Any, chunk: Any) -> bool:
    """Apply one frame to *accumulator*: a withdrawal resets it, else the chunk is fed.

    True only when the chunk carried forward progress (a withdrawal never does), so a caller
    driving a progress watchdog keeps the contract it had before this seam existed.
    """
    if reset_aux_stream_attempt(accumulator, chunk):
        return False
    return bool(accumulator.feed(chunk))


async def consume_aux_stream_async(chunks: Any, accumulator: Any) -> None:
    """Consume an async chunk stream under the same per-frame rule as the synchronous wire."""
    async for chunk in chunks:
        consume_aux_stream_frame(accumulator, chunk)
