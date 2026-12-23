# chart_review_deepagents/events.py
import sys
import json
from langchain_core.messages import AIMessage, ToolMessage


def messages_to_events(messages):
    """Yield AgentEvent dicts for a list of LangChain messages.
    Mirrors packages/agent-provider's AgentEvent taxonomy."""
    for m in messages:
        if isinstance(m, AIMessage):
            # The model's thinking, recovered from the raw response by
            # _ReasoningCaptureMixin in models.py. Emit it BEFORE the visible
            # text and the tool calls, which is the order it was produced in.
            reasoning = (m.additional_kwargs or {}).get("reasoning_content")
            # message_id ties the thinking to the tool calls decided in the SAME
            # turn. Order alone would do it (reasoning, then text, then tool
            # calls, appended sequentially), but a claim-level metric that
            # mis-attributes one turn's reasoning to another turn's answer is
            # wrong in a way nothing downstream can detect, so make the join
            # explicit rather than positional.
            # Omitted rather than emitted as null when the message has no id,
            # so an event either carries a usable join key or visibly has none.
            mid = {"message_id": m.id} if getattr(m, "id", None) else {}
            if reasoning:
                yield {
                    "type": "reasoning",
                    "text": reasoning if isinstance(reasoning, str) else _stringify(reasoning),
                    "tokens": (m.additional_kwargs or {}).get("reasoning_tokens"),
                    "capture": (m.additional_kwargs or {}).get("reasoning_capture"),
                    **mid,
                }
            text = m.content if isinstance(m.content, str) else _stringify(m.content)
            if text:
                yield {"type": "text", "text": text, **mid}
            for tc in (m.tool_calls or []):
                yield {
                    "type": "tool_use",
                    "tool_name": tc.get("name", "unknown"),
                    "tool_input": tc.get("args", {}),
                    "tool_use_id": tc.get("id"),
                    **mid,
                }
        elif isinstance(m, ToolMessage):
            yield {
                "type": "tool_result",
                "tool_use_id": m.tool_call_id,
                "output": m.content if isinstance(m.content, str) else _stringify(m.content),
            }


def _stringify(content):
    # content can be a list of blocks for some providers
    try:
        return "".join(
            b.get("text", "") if isinstance(b, dict) else str(b) for b in content
        )
    except TypeError:
        return str(content)


def emit(event: dict):
    sys.stdout.write(json.dumps(event) + "\n")
    sys.stdout.flush()
