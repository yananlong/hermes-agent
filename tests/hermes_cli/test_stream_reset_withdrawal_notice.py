"""The terminal's live display is the one shipped surface that can withdraw a restated attempt.

``_stream_reset`` (registered as ``agent.stream_reset_callback`` by the CLI setup) closes the
live box, drops the withdrawn fragments that had not been printed yet, prints an explicit
withdrawal notice and lets the retry open a fresh box. These tests exercise that real method on
a real ``HermesCLI`` instance, and pin that a scoped withdrawal only touches its own channel.
"""

import os
import re
import sys

import pytest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", ".."))


def _plain(lines) -> str:
    return re.sub(r"\x1b\[[0-9;]*m", "", "\n".join(lines))


@pytest.fixture
def cli_surface(monkeypatch):
    from cli import HermesCLI
    import cli as climod

    cli = HermesCLI.__new__(HermesCLI)
    cli.streaming_enabled = True
    cli.show_reasoning = True
    cli.final_response_markdown = "raw"
    cli.show_timestamps = False
    cli._reset_stream_state()
    cli._spinner_text = ""
    cli._invalidate = lambda *a, **kw: None
    closed = []
    cli._flush_stream = lambda: closed.append(True)

    printed = []
    monkeypatch.setattr(climod, "_cprint", lambda text: printed.append(text))
    return cli, closed, printed


def test_cli_stream_reset_closes_the_box_and_marks_the_text_withdrawn(cli_surface):
    cli, closed, printed = cli_surface
    cli._stream_box_opened, cli._stream_box_live = True, True
    cli._stream_buf = "half a sentence the provider withdrew"

    assert cli._stream_reset("message-1", ("text", "reasoning")) is True
    assert closed == [True], "the live box must be closed instead of left open under the retry"
    assert cli._stream_buf == "" and cli._reasoning_buf == ""
    assert cli._stream_box_opened is False
    assert "withdrawn" in _plain(printed)


def test_cli_reasoning_only_reset_keeps_the_live_text_box(cli_surface):
    """A reasoning-only withdrawal must not throw away text the provider still stands behind."""
    cli, closed, printed = cli_surface
    cli._stream_box_opened, cli._stream_box_live = True, True
    cli._stream_buf = "kept text "
    cli._reasoning_box_opened = True
    cli._reasoning_buf = "withdrawn thought "

    assert cli._stream_reset("message-1", ("reasoning",)) is True
    assert closed == [], "the text box was not withdrawn"
    assert cli._stream_buf == "kept text "
    assert cli._stream_box_opened is True and cli._stream_box_live is True
    assert cli._reasoning_buf == ""
    assert cli._reasoning_box_opened is False
    notice = _plain(printed)
    assert "reasoning above was withdrawn" in notice
    assert "text above" not in notice


def test_cli_text_only_reset_keeps_the_reasoning_pane(cli_surface):
    cli, closed, printed = cli_surface
    cli._stream_box_opened = True
    cli._stream_buf = "withdrawn text "
    cli._reasoning_buf = "kept thought "

    assert cli._stream_reset("message-1", ("text",)) is True
    assert closed == [True]
    assert cli._reasoning_buf == "kept thought "
    assert "text above was withdrawn" in _plain(printed)


def test_cli_with_streaming_off_reports_it_cannot_withdraw(cli_surface):
    """The core turns this False into a fail-closed error: no display was ever wired."""
    cli, closed, printed = cli_surface
    cli.streaming_enabled = False
    cli._stream_buf = "withdrawn text "

    assert cli._stream_reset("message-1", ("text",)) is False
    assert closed == [] and printed == []
    assert cli._stream_buf == "withdrawn text "
