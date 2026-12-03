#!/usr/bin/env python3
"""Dry run of ``fact_ids_staging_e2e.py`` on the in-memory fake DataEdge.

No network and no on-chain write: ``tests/fakes/fake_dataedge.py`` stands in
for the DataEdge and its subgraph, and for the transport that sends UserOps.
It checks the SCRIPT. Every section must pass here, on a V1-shaped and on a
V2-shaped world, before the script runs on staging, and again after any change
to it.

Two embeddings:

  * ``stub`` (default): a hash of the text. Every text is far from every other
    one, so nothing is ever a near duplicate.
  * ``real``: the Harrier model, read from the local HuggingFace cache with the
    network disabled. The store-time gate then sees the distances it sees on
    staging. Run it before a staging run when the model is cached: the stub
    once passed a scenario that failed on staging (2026-12-03: a text at cosine
    0.86 of a pinned fact, which the gate stopped).

Usage (from python/, with the dev venv):

  PYTHONPATH=src:. python tests/e2e/fact_ids_staging_e2e_dry_run.py <v1|v2> [stub|real] [refuse]

The three flags go in any order; ``stub`` is the default.

``refuse`` routes the fake relay to a DataEdge that is not a staging one. The
script must then stop before its first write.

Exit code: the script's own (0 every check passed, 1 a check failed, 2 it
refused to write); 3 when ``real`` is asked for and the model is not in the
local cache; 64 for a usage error.

The matrix to run before a staging run:

  for w in v1 v2; do for e in stub real; do
    PYTHONPATH=src:. python tests/e2e/fact_ids_staging_e2e_dry_run.py $w $e || break
  done; done
  PYTHONPATH=src:. python tests/e2e/fact_ids_staging_e2e_dry_run.py v1 refuse
"""
from __future__ import annotations

import argparse
import asyncio
import hashlib
import importlib.util
import logging
import os
import sys
from pathlib import Path
from typing import Any

SCRIPT = Path(__file__).with_name("fact_ids_staging_e2e.py")
#: The all-zeros test vector the test suite uses. It never leaves this process:
#: the client below reaches no network.
DEV_PHRASE = "abandon " * 11 + "about"
DEV_WALLET = "0x2C0CF74b2b76110708cA431796367779e3738250"
NOT_A_STAGING_EDGE = "0x" + "11" * 20


def stub_embedding(text: str, **_: Any) -> list:
    """640 stable numbers from the text: never close to another text's."""
    out: list = []
    for i in range(80):
        digest = hashlib.sha256(f"{i}:{text}".encode()).digest()
        out.extend((b - 127.5) / 127.5 for b in digest[:8])
    return out


def load_script():
    spec = importlib.util.spec_from_file_location("fact_ids_staging_e2e", SCRIPT)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


async def main(world: str, embeddings: str, refuse: bool) -> int:
    real = embeddings == "real"
    if real:
        # Before any huggingface_hub import: the model can only come from the
        # cache, so a dry run never downloads.
        os.environ["HF_HUB_OFFLINE"] = "1"
        os.environ["TRANSFORMERS_OFFLINE"] = "1"
    from tests.fakes.fake_dataedge import FakeDataEdge
    from totalreclaw import confirm_indexed as ci, operations, retype_setscope
    from totalreclaw.client import TotalReclaw
    from totalreclaw.embedding import is_model_available_locally
    from totalreclaw.relay import BillingStatus

    if real and not is_model_available_locally():
        print("real: the Harrier model is not in the local HuggingFace cache. Run the stub, "
              "or load the model once with the network on.", flush=True)
        return 3

    e2e = load_script()
    edge = FakeDataEdge(world)
    operations.build_and_send_userop = edge.send
    operations.build_and_send_userop_batch = edge.send_batch
    retype_setscope.build_and_send_userop_batch = edge.send_batch
    if not real:
        # Every module that embeds gets the stub. The script binds
        # ``totalreclaw.embedding.get_embedding`` when it starts, so it gets it too.
        for module in ("totalreclaw.embedding", "totalreclaw.operations", "totalreclaw.retype_setscope"):
            setattr(sys.modules[module], "get_embedding", stub_embedding)
        e2e.get_embedding = stub_embedding
    # The fake confirms in milliseconds: keep every wait at the fake's pace
    # (the two hooks ``tests/test_v2_fact_ids.py`` sets on the fake).
    ci._default_poll_ms = lambda: 5
    ci._default_timeout_ms = lambda: 40
    e2e.INDEX_TIMEOUT_MS = 2_000

    async def fake_open(self) -> None:
        """The script's ``Run.open``: its client, wired to the fake, no phrase, no network."""
        c = TotalReclaw(recovery_phrase=DEV_PHRASE, wallet_address=DEV_WALLET)
        c._registered = True
        c._chain_id_resolved = True
        c._chain_id = 100
        c._data_edge_address = NOT_A_STAGING_EDGE if refuse else e2e.STAGING_DATA_EDGES[world]
        c._relay.query_subgraph = edge.query

        async def register():
            return "dry-run"

        async def chain():
            return 100

        async def status():
            return BillingStatus(tier="free", free_writes_used=len(edge.payload_ids),
                                 free_writes_limit=250)

        c.register, c.resolve_chain_id, c.status = register, chain, status
        self.client = c
        await self.arm()

    e2e.Run.open = fake_open
    # The script's log handler is at WARNING. These INFO lines say which
    # confirmation the pinned-memory gate asked for, which is what a failed
    # check usually comes down to.
    logging.getLogger("totalreclaw.pin_confirm").setLevel(logging.INFO)
    print(f"##### dry run on the {world}-shaped fake, {embeddings} embeddings #####", flush=True)
    code = await e2e.amain(None)
    print(f"fake writes: {len(edge.payload_ids)} | tombstones: {len(edge.tombstoned)}")
    return code


def run(argv: list) -> int:
    parser = argparse.ArgumentParser(
        description="Dry run of fact_ids_staging_e2e.py on the in-memory fake DataEdge.",
        usage="%(prog)s [-h] {v1,v2} [stub | real] [refuse]",
    )
    parser.add_argument("world", choices=("v1", "v2"), help="DataEdge version the fake serves")
    parser.add_argument("flags", nargs="*", metavar="FLAG",
                        help="stub (the default) or real: the embeddings. "
                             "refuse: a DataEdge that is not a staging one. Any order.")
    try:
        args = parser.parse_args(argv[1:])
        unknown = [f for f in args.flags if f not in ("stub", "real", "refuse")]
        if unknown or {"stub", "real"} <= set(args.flags):
            parser.error("flags are stub, real and refuse, with at most one of stub and real")
    except SystemExit:
        return 64     # argparse exits 2, which is the script's "refused to write"
    return asyncio.run(
        main(args.world, "real" if "real" in args.flags else "stub", "refuse" in args.flags)
    )


if __name__ == "__main__":
    sys.exit(run(sys.argv))
