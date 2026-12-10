#!/usr/bin/env python3
"""Staging E2E for the DataEdge re-read after a sponsorship rejection (internal#871).

A throwaway client resolves billing (staging DataEdge V2), then its DataEdge
address is set to the RETIRED staging V1 address, which is what a gateway that
started before the switch holds. The staging paymaster refuses to sponsor a call
to V1 (``sponsorship_call_not_allowed``). The script proves, on the real relay:

  1. a ``remember`` on the stale client: the first attempt is rejected with
     ``sponsorship_call_not_allowed``, the client re-reads billing, the write
     lands on V2 (the V2 subgraph indexes it; its id is ``<sender>:<id>``);
  2. a small ``remember_batch`` on a stale client again (after the 60 s limiter
     window): the same, for the batch path;
  3. a third ``remember`` goes straight to V2 with no re-read and no rejection.

STAGING ONLY: the relay URL is fixed to https://api-staging.totalreclaw.xyz.
The script refuses to write unless billing resolves the staging V2 DataEdge, and
refuses if any address it would use is the production one.

Recovery phrases (hard safety rail): same rules as ``fact_ids_staging_e2e.py``
(whose helpers it uses): a THROWAWAY phrase generated in memory, never printed,
logged, written or put in argv; a redacting logging filter installed before any
client exists; HOME/XDG/state in a fresh temp dir that is scanned at the end
(the run FAILS if 3 consecutive phrase words appear in any file). Hex runs of 32
or more characters are masked in all output.

Usage (from python/, with the dev venv):
  PYTHONPATH=src:. python tests/e2e/dataedge_refresh_staging_e2e.py --self-test
  PYTHONPATH=src:. python tests/e2e/dataedge_refresh_staging_e2e.py [--report out.json]
"""
from __future__ import annotations

import argparse
import asyncio
import json
import re
import shutil
import sys
import time
from pathlib import Path
from typing import Any, Optional

sys.path.insert(0, str(Path(__file__).resolve().parent))
import fact_ids_staging_e2e as base  # noqa: E402  (shared redaction + helpers)

STAGING_URL = base.STAGING_URL
V1 = base.STAGING_DATA_EDGES["v1"]         # retired on staging: the stale address
V2 = base.STAGING_DATA_EDGES["v2"]
PROD = base.PROD_DATA_EDGE
LIMITER_WAIT_S = 62                        # the client re-reads at most once per 60 s

_orig_redact = base.redact


def _mask(text: str) -> str:
    return re.sub(r"(?:0x)?[0-9a-fA-F]{32,}", lambda m: m.group(0)[:6] + "…[hex masked]", text)


def _redact(text: Any) -> str:
    return _mask(_orig_redact(text))


base.redact = _redact      # every line (also the base Checks) goes through the mask


def _same(a: Optional[str], b: str) -> bool:
    return bool(a) and a.lower() == b.lower()


class Spy:
    """What the client did: every write attempt's address and outcome, every re-read."""

    def __init__(self) -> None:
        self.attempts: list = []        # (address used, "ok" | "sponsorship_rejected" | "error")
        self.fetches = 0

    def install(self, client: Any) -> None:
        import totalreclaw.userop as userop

        real_once = userop._submit_userop_once

        async def once(**kw):
            addr = kw.get("data_edge_address")
            try:
                out = await real_once(**kw)
            except Exception as exc:  # noqa: BLE001
                self.attempts.append((addr, "sponsorship_rejected"
                                      if userop._is_sponsorship_rejection(exc) else "error"))
                raise
            self.attempts.append((addr, "ok"))
            return out

        userop._submit_userop_once = once
        real_fetch = client._fetch_data_edge_address

        async def fetch(used):
            self.fetches += 1
            return await real_fetch(used)

        client._fetch_data_edge_address = fetch

    def mark(self) -> tuple:
        return len(self.attempts), self.fetches

    def since(self, mark: tuple) -> tuple:
        return self.attempts[mark[0]:], self.fetches - mark[1]


class Section:
    def __init__(self, checks: Any) -> None:
        self.checks = checks
        self.run = base.Run(checks)
        self.spy = Spy()
        self.stored: list = []

    async def open(self) -> None:
        from mnemonic import Mnemonic
        from totalreclaw.client import TotalReclaw

        phrase = Mnemonic("english").generate(128)
        base._PHRASES.add(phrase)
        self.run.client = TotalReclaw(recovery_phrase=phrase, server_url=STAGING_URL, is_test=True)
        await self.run.arm()
        self.spy.install(self.run.client)

    async def preflight(self) -> None:
        c, sec, client = self.checks, "S0 preflight", self.run.client
        await self.run.register()
        chain_id = await client.resolve_chain_id()
        edge = (client._data_edge_address or "").lower()
        c.that(sec, "chain is Gnosis (100)", chain_id == 100, chain_id)
        c.that(sec, "billing resolves the staging V2 DataEdge", edge == V2, edge[:10])
        c.that(sec, "neither address is the production one", PROD not in (edge, V1.lower(), V2.lower()))
        c.that(sec, "the stale address is the retired staging V1 one", V1.lower() == base.STAGING_DATA_EDGES["v1"])
        c.that(sec, "the relay is staging", client.relay.relay_url.rstrip("/") == STAGING_URL, client.relay.relay_url)
        if edge != V2:
            raise SystemExit(2)         # nothing written yet

    def go_stale(self) -> None:
        assert V1.lower() != PROD
        self.run.client._data_edge_address = V1
        self.run.client._data_edge_from_env = False

    async def indexed_on_v2(self, sec: str, fid: str, label: str) -> None:
        c, run = self.checks, self.run
        c.that(sec, f"{label}: the V2 subgraph indexes the fact", await run.wait_indexed(fid), fid)
        row, _ = await run.blob(fid)
        raw = str((row or {}).get("id", "")).lower()
        c.that(sec, f"{label}: its subgraph id is V2-shaped <sender>:<id>", raw.endswith(":" + fid), raw[:12])

    async def stale_write(self, sec: str, label: str, write) -> None:
        c, client, spy = self.checks, self.run.client, self.spy
        self.go_stale()
        mark = spy.mark()
        result = await write()
        attempts, fetches = spy.since(mark)
        c.that(sec, f"{label}: the first attempt used the stale V1 address and was rejected with "
                    "sponsorship_call_not_allowed",
               bool(attempts) and _same(attempts[0][0], V1) and attempts[0][1] == "sponsorship_rejected", attempts[:1])
        c.that(sec, f"{label}: the client re-read billing once", fetches == 1, fetches)
        c.that(sec, f"{label}: the retry went to V2 and was accepted",
               len(attempts) == 2 and _same(attempts[1][0], V2) and attempts[1][1] == "ok", attempts)
        c.that(sec, f"{label}: the client now holds V2", _same(client._data_edge_address, V2))
        ids = result if isinstance(result, list) else [result]
        c.that(sec, f"{label}: the write returned fact ids", bool(ids) and all(base.uuid_ok(i) for i in ids), ids)
        for i, fid in enumerate(ids):
            await self.indexed_on_v2(sec, fid, f"{label} #{i + 1}")
        self.stored += ids

    async def s1_single(self) -> None:
        client = self.run.client
        await self.stale_write("S1 single write", "remember",
                               lambda: client.remember("Keeps a small garden in Porto", importance=0.8))

    async def s2_batch(self) -> None:
        client = self.run.client
        base.say(f"[wait] {LIMITER_WAIT_S} s so the 60 s re-read limit has passed")
        await asyncio.sleep(LIMITER_WAIT_S)
        facts = [{"text": "Drinks green tea in the morning", "importance": 7, "fact_type": "claim"},
                 {"text": "Cycles to work on weekdays", "importance": 7, "fact_type": "claim"}]
        await self.stale_write("S2 batch write", "remember_batch", lambda: client.remember_batch(facts))

    async def s3_sticks(self) -> None:
        c, sec, client, spy = self.checks, "S3 the new address sticks", self.run.client, self.spy
        mark = spy.mark()
        fid = await client.remember("Plays chess on Sundays", importance=0.8)
        attempts, fetches = spy.since(mark)
        c.that(sec, "one attempt, straight to V2, accepted",
               len(attempts) == 1 and _same(attempts[0][0], V2) and attempts[0][1] == "ok", attempts)
        c.that(sec, "no billing re-read", fetches == 0, fetches)
        await self.indexed_on_v2(sec, fid, "third write")
        self.stored.append(fid)

    async def s4_tidy(self) -> None:
        c, sec = self.checks, "S4 tidy"
        left = await self.run.tidy()
        c.that(sec, "every fact left in the throwaway vault is inactive", bool(left) and not any(left.values()), left)


SECTIONS = ("preflight", "s1_single", "s2_batch", "s3_sticks", "s4_tidy")


async def amain(report_path: Optional[str]) -> int:
    import os
    tmp = base.isolate_env("dataedge-refresh")
    os.environ.pop("TOTALRECLAW_DATA_EDGE_ADDRESS", None)
    os.environ["TOTALRECLAW_SESSION_ID"] = f"dataedge-refresh-e2e-{int(time.time())}"
    base.install_logging()
    checks = base.Checks()
    sec = Section(checks)
    base.get_embedding = None
    report: dict = {"relay": STAGING_URL, "started_utc": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())}
    code, started, ran = 0, time.monotonic(), set()
    try:
        try:
            await sec.open()
        except Exception as exc:  # noqa: BLE001
            checks.that("setup", "the throwaway account is ready", False, exc)
            checks.aborted = True
        for name in SECTIONS:
            base.say(f"--- {name}")
            if code == 2 or checks.aborted:
                checks.skip(name, "an earlier section stopped the run")
                continue
            try:
                await getattr(sec, name)()
            except SystemExit as exc:
                checks.that(name, "billing resolves the staging V2 DataEdge", False, "refused before the first write")
                code = exc.code if isinstance(exc.code, int) else 2
            except Exception as exc:  # noqa: BLE001
                checks.that(name, "the section ran to its end", False, exc)
                checks.aborted = True
            ran.add(name)
        if code != 2 and sec.run.client is not None and "s4_tidy" not in ran:
            base.say("--- tidy after a stopped run")
            sec.run.client._data_edge_address = V2
            _, exc = await base.outcome(sec.run.tidy())
            if exc is not None:
                checks.that("tidy", "the facts left by the stopped run are forgotten", False, exc)
    finally:
        if sec.run.client is not None:
            await base.outcome(sec.run.client.close())
        if code != 2:
            code = 0 if checks.failed == 0 else 1
        leaks = base.scan_for_phrase(tmp)
        shutil.rmtree(tmp, ignore_errors=True)
        report.update({
            "attempts": [(a[:6] if a else None, o) for a, o in sec.spy.attempts],
            "billing_rereads": sec.spy.fetches,
            "passed": sum(1 for r in checks.rows if r.get("ok") is True),
            "failed": checks.failed,
            "seconds": round(time.monotonic() - started, 1),
            "phrase_scan_hits": leaks,
            "checks": checks.rows,
        })
        text = base.redact(json.dumps(report, indent=2, default=str))
        if report_path:
            Path(report_path).write_text(text + "\n", encoding="utf-8")
        else:
            base.say(text)
        if leaks:
            base.say("FAIL phrase words found in files under the temp HOME:", leaks)
            code = 99
        base.say(f"== {report['passed']} passed, {report['failed']} failed, "
                 f"{report['billing_rereads']} billing re-read(s), {report['seconds']} s, exit {code}")
    return code


def main() -> int:
    parser = argparse.ArgumentParser(description="Staging E2E for the DataEdge re-read (internal#871).")
    parser.add_argument("--self-test", action="store_true", help="prove the phrase redaction offline")
    parser.add_argument("--report", help="write the JSON report to this file")
    args = parser.parse_args()
    if args.self_test:
        rc = base.self_test()
        masked = _redact("0x" + "ab" * 20 + " " + "cd" * 32)
        ok = "ab" * 10 not in masked and "cd" * 16 not in masked
        base.say("[self-test]", "OK: long hex runs are masked" if ok else "FAIL: hex not masked")
        return rc or (0 if ok else 1)
    return asyncio.run(amain(args.report))


if __name__ == "__main__":
    sys.exit(main())
