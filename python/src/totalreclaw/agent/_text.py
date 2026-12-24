"""Small text helpers shared across the agent layer."""
from __future__ import annotations

from datetime import datetime, tzinfo
from typing import Optional

import totalreclaw_core

_DAYS = ("Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday")
_MONTHS = (
    "January", "February", "March", "April", "May", "June", "July",
    "August", "September", "October", "November", "December",
)


def _user_timezone() -> Optional[tzinfo]:
    """The timezone set in Hermes, or ``None`` for this machine's."""
    try:
        from hermes_time import now
        return now().tzinfo
    except Exception:  # noqa: BLE001 - not running inside Hermes
        return None


def conversation_date_note(said_at: Optional[str] = None) -> str:
    """The line that tells the extraction LLM when the conversation took place.

    ``said_at`` is an ISO 8601 time, ``None`` for now. It becomes the user's
    local date; a time without a timezone keeps its own date. One that cannot be
    read gives ``""``: no date is better than a wrong one.

    Core ``conversation_date_note``, or the same text for a wheel that predates
    it (both pinned by ``tests/parity/fixtures/conversation-date-note-v1.json``).
    """
    try:
        if said_at is None:
            day = datetime.now(_user_timezone())
        else:
            day = datetime.fromisoformat(said_at.strip().replace("Z", "+00:00"))
            if day.tzinfo is not None:
                day = day.astimezone(_user_timezone())
    except (AttributeError, OSError, OverflowError, ValueError):
        return ""
    core_fn = getattr(totalreclaw_core, "conversation_date_note", None)
    if core_fn is not None:
        return core_fn(f"{day:%Y-%m-%d}")
    # Not strftime: its names follow the machine's language.
    date = f"{_DAYS[day.weekday()]}, {day.day:02d} {_MONTHS[day.month - 1]} {day.year}"
    return (
        f"[This conversation took place on {date}. When a memory depends on when something "
        "happened or will happen, write the calendar date, worked out from this date, instead "
        "of words like today, tomorrow, next month or two weeks ago. If the date can't be "
        "worked out, say what the user said.]\n\n"
    )


#: How much of a conversation one model call reads.
MAX_CONVERSATION_CHARS = 12000


def truncate_messages(messages: list[dict], max_chars: int = MAX_CONVERSATION_CHARS) -> str:
    """Format and truncate messages to fit token budget."""
    lines = []
    total = 0
    for msg in messages:
        line = f"[{msg.get('role', 'unknown')}]: {msg.get('content', '')}"
        if total + len(line) > max_chars:
            break
        lines.append(line)
        total += len(line)
    return "\n\n".join(lines)
