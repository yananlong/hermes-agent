"""Boundary tests for subagent route identity on the API run-event stream."""

import asyncio

import pytest

from gateway.config import PlatformConfig
from gateway.platforms.api_server import APIServerAdapter


@pytest.fixture
def adapter():
    return APIServerAdapter(PlatformConfig(enabled=True))


@pytest.mark.asyncio
async def test_subagent_sse_forwards_resolved_route_identity(adapter):
    run_id = "run_subagent_route"
    loop = asyncio.get_running_loop()
    queue = asyncio.Queue()
    adapter._run_streams[run_id] = queue

    callback = adapter._make_run_event_callback(run_id, loop)
    route = {
        "backend": "advanced-delegation",
        "provider": "openai-codex",
        "model": "resolved-model",
        "reasoning_effort": "high",
    }
    callback(
        "subagent.complete",
        model="requested-model",
        route=route,
        subagent_id="deleg_route",
        status="completed",
    )

    event = await asyncio.wait_for(queue.get(), timeout=1.0)
    assert event["model"] == "requested-model"
    assert event["route"] == route
