"""What this service refuses because only the user may decide it.

A host sends no sign that a person answered, so a "yes" from it is never taken
(``totalreclaw.pii.refuse_all_questions``). Each refusal says that nothing
happened, what the user can do and where. They are counted by reason; the log
gets the numbers, and no text or vault.
"""

from __future__ import annotations

import logging
from collections import Counter
from collections.abc import Mapping
from typing import Any

logger = logging.getLogger(__name__)


class Refusals:
    def __init__(self, app_url: str) -> None:
        self._app_url = app_url
        self._counts: Counter[str] = Counter()

    def answer(self, notice: Mapping[str, Any]) -> dict[str, Any]:
        """The answer for a notice of the client library that has ``refused``."""
        reason = str(notice["refused"])
        done = "changed"
        if reason == "sensitive":
            done = "stored"
            text = (
                f"Nothing was stored: this looks like sensitive data ({notice.get('category')}). "
                "Tell the user. A password manager is the right place for it. Do not store a part or a "
                "description of it instead."
            )
        elif reason == "restates_forgotten":
            done = "stored"
            text = (
                "Nothing was stored: the user asked to forget this before, and it cannot be saved again "
                "from here. Tell the user."
            )
        elif reason == "forget_request":
            done = "stored"
            text = (
                "Nothing was stored: this reads as a request to forget something. To forget a memory, "
                "call totalreclaw_forget with its id."
            )
        elif reason == "pinned_remember":
            done = "stored"
            text = (
                "Nothing was stored: a pinned memory already says something similar, and only the user can "
                f"change a pinned memory. They can unpin or delete it in the TotalReclaw app: {self._app_url}. "
                "After that, call this again."
            )
        else:
            text = (
                "Nothing was changed: this memory is pinned, and only the user can change a pinned memory. "
                f"They can unpin or delete it in the TotalReclaw app: {self._app_url}."
            )
        self._counts[reason] += 1
        answer = {done: False, "refused": reason, "message": text}
        if reason.startswith("pinned") and notice.get("fact_id"):
            answer["memory_id"] = notice["fact_id"]
        return answer

    def log(self) -> None:
        if self._counts:
            logger.info("memory.refusals", extra=dict(self._counts))
            self._counts.clear()
