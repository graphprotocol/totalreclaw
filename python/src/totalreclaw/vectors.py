"""A new vector as core reads it. Stored ones: ``crypto.decrypt_embedding``."""
from __future__ import annotations

import math
from typing import Iterable, Optional


def finite_vector(vector: Optional[Iterable[float]]) -> list[float]:
    """``vector`` as floats, or ``[]`` if it is missing or not finite.

    ``json.dumps`` writes NaN and infinity as tokens that are not JSON, so one
    such vector would make core refuse the whole call.
    """
    values = [] if vector is None else [float(x) for x in vector]
    return values if all(math.isfinite(x) for x in values) else []
