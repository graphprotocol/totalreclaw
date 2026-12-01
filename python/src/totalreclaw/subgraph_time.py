"""Parse timestamps that come back from the subgraph.

The subgraph sends ``timestamp`` and ``createdAt`` as BigInt strings of
integer Unix seconds (for example ``"1764547200"``). Older tests and some
tools passed ISO 8601 strings, so those are still accepted as a fallback.
"""

from __future__ import annotations

from datetime import datetime, timezone
from typing import Any

#: Values above this are milliseconds, not seconds (1e11 s is year 5138).
_MS_THRESHOLD = 1e11
#: Anything after the year 3000 is garbage, not a fact date.
_MAX_SECONDS = 32503680000.0


def _clamp(value: float) -> float:
    """0.0 for NaN, inf, <= 0 or after year 3000; else the value."""
    if value != value or value <= 0 or value > _MAX_SECONDS:
        return 0.0
    return value


def parse_subgraph_timestamp(raw: Any) -> float:
    """Return Unix seconds for a subgraph timestamp, or ``0.0`` if unusable.

    Accepts an int, a float, a string of digits (seconds; milliseconds when
    the value is above 1e11), or an ISO 8601 string with or without ``Z``.
    """
    if raw is None or isinstance(raw, bool):
        return 0.0
    try:
        if isinstance(raw, (int, float)):
            value = float(raw)
        else:
            text = str(raw).strip()
            if not text:
                return 0.0
            try:
                value = float(text)
            except ValueError:
                dt = datetime.fromisoformat(text.replace("Z", "+00:00"))
                if dt.tzinfo is None:
                    dt = dt.replace(tzinfo=timezone.utc)
                return _clamp(dt.timestamp())
        if value > _MS_THRESHOLD:
            value /= 1000.0
        return _clamp(value)
    except (ValueError, TypeError, OverflowError, OSError):
        return 0.0
