"""The history read that feeds a child chat expands tool results only on request.

``_history_to_messages`` ships a compact display projection: a tool row carries its
name, a short ``context`` and its args, never the result body. Three callers may
widen it — an authored card needing its original result (write_file, patch,
skill_manage, clarify), a native Codex row whose transcript part renderer reads the
content, and the parent-authorized ``subagent_id`` read whose open chat shows the
child's real output. An ordinary parent resume must stay compact, so a widening of
the default is a payload regression on every resume, not a test detail.
"""

from __future__ import annotations

from tui_gateway import server


def _call_and_result() -> list[dict]:
    return [
        {
            "content": "",
            "role": "assistant",
            "tool_calls": [
                {"function": {"arguments": '{"pattern":"x"}', "name": "search_files"}, "id": "call_1"}
            ],
        },
        {"content": "full search output", "role": "tool", "tool_call_id": "call_1"},
    ]


def test_ordinary_history_keeps_the_tool_result_body_out():
    rows = server._history_to_messages(_call_and_result())

    # The empty assistant tool-call row is projected away; the tool row is the read.
    assert [row["role"] for row in rows] == ["tool"]
    assert "content" not in rows[0]
    # The compact row still names the call so the collapsed line renders.
    assert rows[0]["name"] == "search_files"
    assert rows[0]["context"]


def test_child_chat_read_opts_in_to_every_tool_result():
    rows = server._history_to_messages(_call_and_result(), include_tool_results=True)

    assert rows[0]["role"] == "tool"
    assert rows[0]["content"] == "full search output"
