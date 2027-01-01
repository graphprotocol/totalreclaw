"""The embedding model. It runs in its own thread, so a text never stops the other requests."""

from __future__ import annotations

import asyncio
import logging
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor
from typing import Final

from totalreclaw import embedding

logger = logging.getLogger(__name__)

# The first text loads the model. A caller goes on without a vector after this long.
WAIT_S: Final = 20.0


class Embedder:
    def __init__(self, model: Callable[[str], list[float]] | None = None) -> None:
        self._model = model or (lambda text: embedding.get_embedding(text))
        # One thread: the model itself uses every core of the machine.
        self._thread = ThreadPoolExecutor(max_workers=1, thread_name_prefix="embed")

    async def embed(self, text: str) -> list[float] | None:
        """``None`` when the model cannot be used or is too slow: words still find the memory."""
        running = asyncio.get_running_loop().run_in_executor(self._thread, self._model, text)
        try:
            return await asyncio.wait_for(running, WAIT_S)
        except Exception:
            logger.warning("memory.embed.failed", exc_info=True)
            return None

    def close(self) -> None:
        self._thread.shutdown(wait=False, cancel_futures=True)
