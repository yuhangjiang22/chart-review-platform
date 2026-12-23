from langchain_core.messages import AIMessage, ToolMessage
from chart_review_deepagents.events import messages_to_events


def test_ai_text_and_tool_call():
    msg = AIMessage(
        content="hello",
        tool_calls=[{"name": "read_note", "args": {"note_id": "n1"}, "id": "tc1"}],
    )
    events = list(messages_to_events([msg]))
    assert {"type": "text", "text": "hello"} in events
    assert any(
        e["type"] == "tool_use"
        and e["tool_name"] == "read_note"
        and e["tool_use_id"] == "tc1"
        for e in events
    )


def test_tool_message():
    msg = ToolMessage(content="note body", tool_call_id="tc1")
    events = list(messages_to_events([msg]))
    assert events == [
        {"type": "tool_result", "tool_use_id": "tc1", "output": "note body"}
    ]


def test_reasoning_event_and_turn_join():
    """The chain of thought is emitted before the turn's text and tool calls,
    and all three carry the same message_id so a claim-level metric can tell
    which turn a thought belongs to. Regression for the 2026-10-26 run, where
    the thinking was captured by the server and discarded by this file."""
    msg = AIMessage(
        content="committing",
        id="lc_run-abc-0",
        additional_kwargs={
            "reasoning_content": "The report is dated June 3.",
            "reasoning_tokens": 7,
            "reasoning_capture": "ok",
        },
        tool_calls=[{"name": "set_question_answer", "args": {"question_id": "MT10"}, "id": "tc9"}],
    )
    events = list(messages_to_events([msg]))
    assert [e["type"] for e in events] == ["reasoning", "text", "tool_use"]
    assert events[0]["text"] == "The report is dated June 3."
    assert events[0]["tokens"] == 7
    assert {e["message_id"] for e in events} == {"lc_run-abc-0"}


def test_message_id_omitted_when_absent():
    """An event carries a usable join key or visibly has none — never a null
    that a metric could silently group on."""
    events = list(messages_to_events([AIMessage(content="hi")]))
    assert "message_id" not in events[0]
