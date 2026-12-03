#!/usr/bin/env python3
"""Staging E2E for fact ids on DataEdge V1 and V2 (totalreclaw#874).

Drives the real Python client and the Hermes tools against the STAGING relay.
Proves, on the subgraph that answers, that every flow which names a fact by
id works with the bare payload id and with the ``<sender>:<id>`` form, that a
missing or foreign id changes nothing, and that a forget is confirmed only by
an inactive row. ``tests/test_v2_fact_ids.py`` runs the same flows on an
in-memory subgraph; this script is the run on a real one. Run it on V1, and
again after the relay switches to V2.

STAGING ONLY: the relay URL is fixed to https://api-staging.totalreclaw.xyz,
and the script refuses to write unless billing resolves a STAGING DataEdge
(V1 or V2), never the production one.

Recovery phrases (hard safety rail) - every account uses a THROWAWAY phrase:
  * generated in memory (``mnemonic`` dev dependency);
  * never printed, never logged, never written to disk, never in argv;
  * a redacting logging filter (full phrase and each word) is installed before
    any client exists, and every line goes through ``redact()``;
  * HOME, XDG_* and the TotalReclaw state directory point at a fresh temp
    directory. At the end it is scanned: the run FAILS if any 3 consecutive
    phrase words appear in any file there;
  * ``--self-test`` proves the redaction offline, with no network.

Before a staging run, and after any change to this file, run it offline:
``fact_ids_staging_e2e_dry_run.py`` next to it runs this script against the
in-memory DataEdge (``tests/fakes/fake_dataedge.py``), on a V1-shaped and on a
V2-shaped world.

Usage (from python/, with the dev venv):
  PYTHONPATH=src:. python tests/e2e/fact_ids_staging_e2e.py --self-test
  PYTHONPATH=src:. python tests/e2e/fact_ids_staging_e2e.py [--report out.json]
"""
from __future__ import annotations

import argparse
import asyncio
import base64
import json
import logging
import os
import re
import shutil
import sys
import tempfile
import time
from pathlib import Path
from typing import Any, Optional

STAGING_URL = "https://api-staging.totalreclaw.xyz"
# The DataEdge that each staging subgraph indexes (contracts/deployed-addresses.json).
STAGING_DATA_EDGES = {
    "v1": "0xe7a4d2677b686e13775ba9092631089e35f0bb91",
    "v2": "0xd3dce61edbcfc76c781a617bed722bbdc23a57c6",
}
PROD_DATA_EDGE = "0xc445af1d4eb9fce4e1e61fe96ea7b8febf03c5ca"
OTHER = "0x" + "77" * 20                  # an account that is not this one
MISSING = "00000000-0000-4000-8000-000000000000"
PAYLOAD_ID = re.compile(r"[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}\Z")
INDEX_TIMEOUT_MS = 120_000                # one write to show on the subgraph
_PHRASES: set = set()                     # every phrase this process ever used
get_embedding: Any = None                 # bound in ``amain``, after the env is isolated


# ---------------------------------------------------------------------------
# redaction (installed before anything else)
# ---------------------------------------------------------------------------


def _frags() -> list:
    out = set()
    for p in _PHRASES:
        out.add(p)
        out.update(w for w in p.split() if len(w) >= 3)
    return sorted(out, key=len, reverse=True)


def redact(text: Any) -> str:
    out = str(text)
    for f in _frags():
        out = out.replace(f, "[REDACTED]")
    return out


def say(*parts: Any) -> None:
    print(redact(" ".join(str(p) for p in parts)), flush=True)


class RedactingFilter(logging.Filter):
    def filter(self, record: logging.LogRecord) -> bool:
        try:
            msg = record.getMessage()
        except Exception:
            msg = str(record.msg)
        record.msg = redact(msg)
        record.args = ()
        if record.exc_info:
            record.exc_text = redact(logging.Formatter().formatException(record.exc_info))
            record.exc_info = None
        return True


def install_logging() -> None:
    handler = logging.StreamHandler(sys.stderr)
    handler.addFilter(RedactingFilter())
    handler.setFormatter(logging.Formatter("%(asctime)s %(name)s %(levelname)s %(message)s"))
    root = logging.getLogger()
    root.handlers[:] = [handler]
    root.setLevel(logging.WARNING)


def isolate_env(label: str) -> Path:
    """A fresh HOME and state directory; the model cache stays where it is."""
    real_home = Path.home()
    tmp = Path(tempfile.mkdtemp(prefix=f"tr-e2e-{label}-"))
    os.environ["HOME"] = str(tmp)
    for k in ("XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME"):
        os.environ[k] = str(tmp / k.lower())
    os.environ["TOTALRECLAW_STATE_DIR"] = str(tmp / "state")
    os.environ["HERMES_HOME"] = str(tmp / "hermes")
    os.environ["TOTALRECLAW_NO_KEYCHAIN"] = "1"
    os.environ.pop("TOTALRECLAW_CREDENTIALS_PATH", None)
    os.environ.pop("TOTALRECLAW_RECOVERY_PHRASE", None)
    # ``embedding.py`` reads $HF_HOME/hub; the default is under HOME, which
    # now points at an empty directory.
    model_cache = real_home / ".cache" / "huggingface"
    if model_cache.is_dir() and "HF_HOME" not in os.environ:
        os.environ["HF_HOME"] = str(model_cache)
    os.environ.setdefault("TOTALRECLAW_SESSION_ID", f"fact-ids-e2e-{int(time.time())}")
    return tmp


def scan_for_phrase(root: Path) -> list:
    """Files under ``root`` carrying 3 consecutive words of any used phrase."""
    hits = []
    triples = []
    for p in _PHRASES:
        w = p.split()
        triples += [" ".join(w[i:i + 3]) for i in range(len(w) - 2)]
    for f in root.rglob("*"):
        if not f.is_file():
            continue
        try:
            data = f.read_text(errors="ignore")
        except Exception:
            continue
        if any(t in data for t in triples):
            hits.append(str(f.relative_to(root)))
    return hits


def self_test() -> int:
    from mnemonic import Mnemonic

    phrase = Mnemonic("english").generate(128)
    _PHRASES.add(phrase)
    words = phrase.split()
    sample = f"traceback mnemonic='{phrase}' words {words[0]} {words[1]} {words[2]} and a URL"
    red = redact(sample)
    leaked = [w for w in words if len(w) >= 3 and w in red]
    install_logging()
    rec = logging.LogRecord("x", logging.ERROR, "f", 1, "boom %s", (phrase,), None)
    RedactingFilter().filter(rec)
    leaked += [w for w in words if len(w) >= 3 and w in rec.getMessage()]
    tmp = isolate_env("selftest")
    (tmp / "state").mkdir()
    (tmp / "state" / "innocent.txt").write_text("nothing here")
    clean = scan_for_phrase(tmp) == []
    (tmp / "state" / "leak.txt").write_text(f"oops {words[3]} {words[4]} {words[5]}")
    caught = scan_for_phrase(tmp) == ["state/leak.txt"]
    shutil.rmtree(tmp, ignore_errors=True)
    ok = not leaked and clean and caught
    say("[self-test]", "OK: no phrase word survives redaction; temp-dir scan works" if ok else
        f"FAIL leaked={len(leaked)} clean={clean} caught={caught}")
    return 0 if ok else 1


# ---------------------------------------------------------------------------
# checks
# ---------------------------------------------------------------------------


def short(value: Any, limit: int = 300) -> str:
    """A compact, printable form of a result or an exception."""
    if isinstance(value, BaseException):
        text = f"{type(value).__name__}: {value}"
    else:
        try:
            text = json.dumps(value, default=str)
        except Exception:  # noqa: BLE001 - only for display
            text = repr(value)
    text = re.sub(r"\s+", " ", text)
    return text if len(text) <= limit else text[:limit] + "…"


class Checks:
    """One row per assertion. The report is the list of rows."""

    def __init__(self) -> None:
        self.rows: list = []
        self.failed = 0
        self.aborted = False            # a section crashed: the rest is not run

    def that(self, section: str, name: str, ok: Any, detail: Any = None) -> bool:
        ok = bool(ok)
        self.failed += not ok
        row = {"section": section, "check": name, "ok": ok}
        if not ok:
            row["detail"] = short(detail)
        self.rows.append(row)
        say(("PASS " if ok else "FAIL ") + f"[{section}] {name}",
            "" if ok else f"got: {short(detail)}")
        return ok

    def note(self, section: str, name: str, value: Any) -> None:
        """An observation, not an assertion."""
        self.rows.append({"section": section, "note": name, "value": short(value, 200)})
        say(f"NOTE [{section}] {name}: {short(value, 200)}")

    def skip(self, section: str, reason: str) -> None:
        self.failed += 1
        self.rows.append({"section": section, "check": "the section ran", "ok": False,
                          "detail": f"not run: {reason}"})
        say(f"FAIL [{section}] not run: {reason}")

    async def raises(self, section: str, name: str, exc_type: type, coro, match: str = "") -> bool:
        """The awaitable raises ``exc_type`` (with ``match`` in its message)."""
        result, exc = await outcome(coro)
        ok = isinstance(exc, exc_type) and (not match or match in str(exc))
        return self.that(section, name, ok, exc if exc is not None else f"no exception, result {short(result)}")


async def outcome(coro):
    """``(result, None)`` or ``(None, exception)``: the script records, it does not crash."""
    try:
        return await coro, None
    except Exception as exc:  # noqa: BLE001
        return None, exc


def uuid_ok(fid: Any) -> bool:
    return bool(isinstance(fid, str) and PAYLOAD_ID.match(fid))


class Run:
    """One throwaway account on staging, and what the sections share."""

    def __init__(self, checks: Checks) -> None:
        self.checks = checks
        self.sent: list = []            # every UserOp send that reached the transport
        self.client: Any = None
        self.sa = ""
        self.forms: dict = {}
        self.edge_version = ""
        self.shape = ""
        self.tier = ""
        self.quota_before: Optional[int] = None
        self.a = self.b = self.a1 = self.a_last = ""

    # -- plumbing --

    def _spy(self, real, name):
        async def spy(*args, **kwargs):
            self.sent.append(name)
            return await real(*args, **kwargs)
        return spy

    async def open(self) -> None:
        from mnemonic import Mnemonic
        from totalreclaw.client import TotalReclaw

        phrase = Mnemonic("english").generate(128)
        _PHRASES.add(phrase)
        self.client = TotalReclaw(recovery_phrase=phrase, server_url=STAGING_URL, is_test=True)
        await self.arm()

    async def arm(self) -> None:
        """The account, its id forms and the write counter."""
        from totalreclaw import operations, retype_setscope

        self.sa = (await self.client.resolve_address()).lower()
        self.forms = {
            "bare": lambda fid: fid,
            "composite": lambda fid: f"{self.sa}:{fid}",
            "upper": lambda fid: "0X" + self.sa[2:].upper() + ":" + fid,
        }
        try:
            from eth_utils import to_checksum_address
            self.forms["checksum"] = lambda fid: f"{to_checksum_address(self.sa)}:{fid}"
        except Exception:  # noqa: BLE001 - an optional form
            pass
        # Count every UserOp that reaches the transport: a refused id sends none.
        for module, name in ((operations, "build_and_send_userop"),
                             (operations, "build_and_send_userop_batch"),
                             (retype_setscope, "build_and_send_userop_batch")):
            setattr(module, name, self._spy(getattr(module, name), name))

    async def register(self) -> None:
        # /v1/register allows 50 per IP per hour: wait out a 429, never skip.
        for attempt in range(70):
            _, exc = await outcome(self.client.register())
            if exc is None:
                return
            if "429" not in str(exc) or attempt == 69:
                raise exc
            say("[register] rate-limited; waiting 60 s")
            await asyncio.sleep(60)

    async def wait_indexed(self, fid: str, expect: str = "active") -> bool:
        """Core's own read-after-write poll, on the real subgraph."""
        from totalreclaw import confirm_indexed as ci
        return await ci.confirm_indexed(
            fid, self.client.relay, owner=self.sa, expect=expect, timeout_ms=INDEX_TIMEOUT_MS
        )

    async def store(self, text: str) -> str:
        fid = await self.client.remember(text, importance=0.8)
        await self.wait_indexed(fid)
        return fid

    async def state(self, fid: str) -> dict:
        return await self.client.get_fact_state(fid)

    async def blob(self, fid: str):
        """``(raw row, decrypted inner blob)``; the raw id stays inside this script."""
        from totalreclaw import operations
        from totalreclaw.crypto import decrypt
        row = await operations._fetch_fact_by_id(fid, self.sa, self.client.relay)
        if row is None:
            return None, None
        hex_blob = row["encryptedBlob"]
        hex_blob = hex_blob[2:] if hex_blob[:2] in ("0x", "0X") else hex_blob
        inner = decrypt(base64.b64encode(bytes.fromhex(hex_blob)).decode("ascii"),
                        self.client.keys.encryption_key)
        return row, json.loads(inner)

    # -- sections --

    async def s0_preflight(self) -> None:
        c, sec = self.checks, "S0 preflight"
        await self.register()
        chain_id = await self.client.resolve_chain_id()
        edge = (getattr(self.client, "_data_edge_address", "") or "").lower()
        c.that(sec, "chain is Gnosis (100)", chain_id == 100, chain_id)
        self.edge_version = next((v for v, a in STAGING_DATA_EDGES.items() if a == edge), "")
        c.that(sec, "DataEdge is a staging one", self.edge_version in STAGING_DATA_EDGES, edge)
        c.that(sec, "DataEdge is not the production one", edge != PROD_DATA_EDGE, edge)
        status = await self.client.status()
        self.tier, self.quota_before = status.tier, status.free_writes_used
        c.that(sec, "account has a tier", status.tier in ("free", "pro"), status.tier)
        if self.edge_version not in STAGING_DATA_EDGES:
            # Nothing was written: refuse before the first store.
            raise SystemExit(2)
        c.note(sec, "subgraph", f"DataEdge V{self.edge_version[1]} ({edge}), tier {self.tier}")

    async def s1_reads(self) -> None:
        c, sec = self.checks, "S1 reads return payload ids"
        self.a = await self.store("Lives in Porto")
        self.b = await self.store("Likes green tea")
        row, _ = await self.blob(self.a)
        raw = str((row or {}).get("id", "")).lower()
        self.shape = ("bare payload id (V1-shaped)" if raw == self.a else
                      "<sender>:<payload id> (V2-shaped)" if raw.endswith(":" + self.a) else
                      f"unrecognized, {len(raw)} characters")
        c.note(sec, "subgraph id of a stored fact", self.shape)
        c.that(sec, "remember returns payload ids", uuid_ok(self.a) and uuid_ok(self.b),
               [self.a, self.b])

        def ids(results) -> list:
            return sorted(r.id for r in results)

        both = sorted([self.a, self.b])
        query = "Where does the user live? Porto tea"
        lexical = await self.client.recall(query, top_k=20)
        ranked = await self.client.recall(query, query_embedding=get_embedding(query), top_k=20)
        export = await self.client.export_all()
        recent = await self.client.fetch_recent_facts()
        c.that(sec, "lexical recall lists both facts by payload id", ids(lexical) == both, ids(lexical))
        c.that(sec, "recall with a query embedding lists both facts", ids(ranked) == both, ids(ranked))
        c.that(sec, "export lists both facts by payload id",
               sorted(f["id"] for f in export) == both, [f["id"] for f in export])
        c.that(sec, "recent facts list both facts by payload id",
               sorted(f["id"] for f in recent) == both, [f["id"] for f in recent])
        c.that(sec, "payload_fact_id maps the composite form to the payload id",
               await self.client.payload_fact_id(self.forms["composite"](self.b)) == self.b)
        await c.raises(sec, "payload_fact_id refuses another account's id", ValueError,
                       self.client.payload_fact_id(f"{OTHER}:{self.b}"), "another account")

    async def s2_pin_state(self) -> None:
        c, sec = self.checks, "S2 pin state by id"
        r = await self.client.pin_fact(self.a)
        c.that(sec, "pin succeeds and is confirmed", r.get("success") is True and "partial" not in r, r)
        self.a1 = r.get("new_fact_id") or ""
        c.that(sec, "pin returns payload ids", uuid_ok(r.get("fact_id")) and uuid_ok(self.a1), r)
        c.that(sec, "the replacement is indexed active", await self.wait_indexed(self.a1))
        c.that(sec, "the replaced fact is indexed inactive", await self.wait_indexed(self.a, "inactive"))
        for name, form in self.forms.items():
            c.that(sec, f"the pinned fact reads as pinned ({name} form)",
                   await self.client.get_fact_pin_status(form(self.a1)) is True)
        c.that(sec, "an unpinned fact reads as not pinned",
               await self.client.get_fact_pin_status(self.b) is False)
        c.that(sec, "state of the pinned fact",
               await self.state(self.a1) == {"active": True, "pinned": True}, await self.state(self.a1))
        c.that(sec, "state of the replaced fact",
               await self.state(self.a) == {"active": False, "pinned": False}, await self.state(self.a))
        await c.raises(sec, "pin state of a missing fact raises (it is never 'not pinned')",
                       LookupError, self.client.get_fact_pin_status(self.forms["composite"](MISSING)))
        c.that(sec, "state of a missing fact",
               await self.state(MISSING) == {"active": False, "pinned": False}, await self.state(MISSING))
        await c.raises(sec, "state of another account's id raises", ValueError,
                       self.state(f"{OTHER}:{self.b}"), "another account")
        hits = [x for x in await self.client.recall(
                    "Porto", query_embedding=get_embedding("Porto"), top_k=20) if x.id == self.a1]
        c.that(sec, "recall flags the pinned fact", bool(hits) and hits[0].pinned is True,
               [(x.id, x.pinned) for x in hits])

    async def s3_pin_guard(self) -> None:
        from totalreclaw.agent.extraction import ExtractedFact
        from totalreclaw.agent.pin_guard import apply_pin_guard

        c, sec = self.checks, "S3 pin guard"

        def action(kind: str, fid: str):
            return ExtractedFact(text="Lives in Faro now", type="claim", importance=8, action=kind,
                                 existing_fact_id=fid, source="user")

        before = len(self.sent)
        kept = await apply_pin_guard(
            [action("UPDATE", self.forms["composite"](self.a1)), action("DELETE", self.a1)], self.client
        )
        c.that(sec, "UPDATE and DELETE on a pinned fact are dropped", kept == [], kept)
        c.that(sec, "the guard sends no write", len(self.sent) == before, self.sent[before:])
        c.that(sec, "the pinned fact is still active and pinned",
               await self.state(self.a1) == {"active": True, "pinned": True}, await self.state(self.a1))
        kept = await apply_pin_guard(
            [action("DELETE", self.forms.get("checksum", self.forms["bare"])(self.b))], self.client
        )
        c.that(sec, "DELETE on an unpinned fact is kept, with the payload id",
               len(kept) == 1 and kept[0].action == "DELETE" and kept[0].existing_fact_id == self.b,
               [(k.action, k.existing_fact_id) for k in kept])
        c.that(sec, "the guard still sent no write", len(self.sent) == before, self.sent[before:])

    async def s4_rewrites(self) -> None:
        c, sec = self.checks, "S4 unpin, pin, retype, set_scope"
        returned: list = []

        def landed(r: dict, old: str) -> bool:
            returned.extend([r.get("fact_id"), r.get("new_fact_id")])
            return r.get("success") is True and "partial" not in r and r.get("fact_id") == old

        async def settled(old: str, new: str) -> None:
            await self.wait_indexed(new)
            await self.wait_indexed(old, "inactive")

        cur = self.a1
        r = await self.client.unpin_fact(cur)
        c.that(sec, "unpin by the bare id succeeds and is confirmed", landed(r, cur), r)
        cur = r.get("new_fact_id") or cur
        await settled(self.a1, cur)
        c.that(sec, "state after unpin", await self.state(cur) == {"active": True, "pinned": False},
               await self.state(cur))

        old, cur = cur, cur
        r = await self.client.pin_fact(self.forms["composite"](cur))
        c.that(sec, "pin by the composite id succeeds and is confirmed", landed(r, old), r)
        cur = r.get("new_fact_id") or cur
        await settled(old, cur)
        c.that(sec, "state after pin", await self.state(cur) == {"active": True, "pinned": True},
               await self.state(cur))

        before = len(self.sent)
        r = await self.client.pin_fact(self.forms["composite"](cur))
        c.that(sec, "pin again is idempotent and sends no write",
               r.get("idempotent") is True and r.get("fact_id") == cur and len(self.sent) == before, r)

        old, cur = cur, cur
        r = await self.client.retype(cur, "preference")
        c.that(sec, "retype succeeds and is confirmed", landed(r, old), r)
        cur = r.get("new_fact_id") or cur
        await settled(old, cur)
        _, inner = await self.blob(cur)
        got = {k: (inner or {}).get(k) for k in ("type", "pin_status", "superseded_by")}
        c.that(sec, "the retyped fact carries the new type, the pin and superseded_by",
               got == {"type": "preference", "pin_status": "pinned", "superseded_by": old}, got)

        old, cur = cur, cur
        r = await self.client.set_scope(self.forms["upper"](cur), "health")
        c.that(sec, "set_scope by the upper-case form succeeds and is confirmed", landed(r, old), r)
        cur = r.get("new_fact_id") or cur
        await settled(old, cur)
        _, inner = await self.blob(cur)
        got = {k: (inner or {}).get(k) for k in ("type", "scope", "pin_status", "superseded_by")}
        c.that(sec, "the re-scoped fact keeps its type and pin and carries the new scope",
               got == {"type": "preference", "scope": "health", "pin_status": "pinned",
                       "superseded_by": old}, got)
        self.a_last = cur
        c.that(sec, "every id the rewrites returned is a payload id", all(uuid_ok(x) for x in returned),
               returned)

    async def s5_refused(self) -> None:
        c, sec = self.checks, "S5 refused before any write"
        calls = {
            "pin": lambda i: self.client.pin_fact(i),
            "unpin": lambda i: self.client.unpin_fact(i),
            "retype": lambda i: self.client.retype(i, "preference"),
            "set_scope": lambda i: self.client.set_scope(i, "health"),
        }
        foreign = {
            "lower-case": lambda fid: f"{OTHER}:{fid}",
            "upper-case": lambda fid: "0X" + OTHER[2:].upper() + ":" + fid,
        }
        def refused_without_write(result, exc, before: int, foreign: bool) -> bool:
            if exc is not None:
                # Another account's id says so; a missing fact may say anything.
                said_no = not foreign or (isinstance(exc, ValueError) and "another account" in str(exc))
            else:
                said_no = isinstance(result, dict) and not result.get("success")
            return said_no and len(self.sent) == before

        for op, call in calls.items():
            for name, make in foreign.items():
                before = len(self.sent)
                result, exc = await outcome(call(make(self.b)))
                c.that(sec, f"{op} refuses another account's id ({name}) and sends no write",
                       refused_without_write(result, exc, before, foreign=True),
                       exc if exc else result)
            before = len(self.sent)
            result, exc = await outcome(call(self.forms["composite"](MISSING)))
            c.that(sec, f"{op} on a missing fact sends no write",
                   refused_without_write(result, exc, before, foreign=False),
                   exc if exc else result)
            await c.raises(sec, f"{op} refuses an empty id", ValueError, call("   "))

    async def s6_confirm(self) -> None:
        from totalreclaw import confirm_indexed as ci

        c, sec = self.checks, "S6 read-after-write confirm"
        live = self.a_last
        relay, kw = self.client.relay, dict(owner=self.sa, poll_interval_ms=1_000)
        c.that(sec, "an active fact resolves as active",
               await ci.confirm_indexed(self.forms.get("checksum", self.forms["composite"])(live),
                                        relay, expect="active", **kw) is True)
        c.that(sec, "an active fact never resolves as inactive",
               await ci.confirm_indexed(live, relay, expect="inactive", timeout_ms=3_000, **kw) is False)
        c.that(sec, "a missing fact never resolves as active",
               await ci.confirm_indexed(MISSING, relay, expect="active", timeout_ms=3_000, **kw) is False)
        t0 = time.monotonic()
        gave_up = await ci.confirm_indexed(
            self.forms["composite"](MISSING), relay, expect="inactive", timeout_ms=60_000, **kw
        )
        secs = round(time.monotonic() - t0, 1)
        c.that(sec, "a missing fact never resolves as inactive, and the poll gives up early",
               gave_up is False and secs < 30, f"result {gave_up} after {secs} s")
        await c.raises(sec, "confirm refuses another account's id", ValueError,
                       ci.confirm_indexed(f"{OTHER}:{live}", relay, expect="active", **kw),
                       "another account")
        try:
            await ci.confirm_indexed(live, relay, expect="active")   # no owner
            needs_owner = False
        except TypeError:
            needs_owner = True
        c.that(sec, "confirm needs the owner", needs_owner)

    async def s7_forget(self) -> None:
        c, sec = self.checks, "S7 forget"
        r = await self.client.forget(f" {self.forms['composite'](self.b)}\n", suppress_reextraction=True)
        c.that(sec, "forget by the composite id, with surrounding whitespace, succeeds and is confirmed",
               r.get("success") is True and r.get("fact_id") == self.b and "partial" not in r, r)
        c.that(sec, "the subgraph shows the fact inactive",
               await self.state(self.b) == {"active": False, "pinned": False}, await self.state(self.b))
        entries = [(e["id"], e.get("text")) for e in self.client.forget_ledger.entries()]
        c.that(sec, "the forget ledger holds the payload id and the text",
               entries == [(self.b, "Likes green tea")], entries)

    async def s8_tools(self) -> None:
        from totalreclaw.hermes import tools
        from totalreclaw.hermes.state import PluginState
        from totalreclaw.pii import note_turn_completed

        c, sec = self.checks, "S8 Hermes tools"
        state = PluginState()
        state._client = self.client

        async def tool(op: str, fid: str, **extra) -> dict:
            args = {
                "forget": {"fact_id": fid},
                "unpin": {"fact_id": fid},
                "pin": {"fact_id": fid},
                "retype": {"fact_id": fid, "new_type": "preference"},
                "set_scope": {"fact_id": fid, "new_scope": "health"},
                "replace": {"text": "Lives in Faro", "replaces": fid, "force": True},
            }[op]
            args.update(extra)             # the tools read ``confirm_token`` from their arguments
            fn = tools.remember if op == "replace" else getattr(tools, op)
            return json.loads(await fn(args, state))

        async def remember(text: str, **extra) -> dict:
            return json.loads(await tools.remember({"text": text, **extra}, state))

        out = await remember("Likes tea", force=True)
        t = out.get("fact_id", "")
        c.that(sec, "totalreclaw_remember returns a payload id",
               uuid_ok(t) and "error" not in out, out)
        c.that(sec, "the stored fact is indexed", await self.wait_indexed(t))
        out = json.loads(await tools.recall({"query": "tea", "top_k": 20}, state))
        got = [m.get("id") for m in out.get("memories", [])]
        c.that(sec, "totalreclaw_recall returns payload ids",
               got and all(uuid_ok(x) for x in got) and t in got, got or out)

        out = await tool("pin", self.forms["composite"](t))
        t1 = out.get("new_fact_id", "")
        c.that(sec, "totalreclaw_pin accepts the composite id and returns payload ids",
               out.get("pinned") is True and out.get("fact_id") == t and uuid_ok(t1), out)
        await self.wait_indexed(t1)
        await self.wait_indexed(t, "inactive")

        before = len(self.sent)
        first = await tool("forget", t1)
        c.that(sec, "forget of a pinned memory asks first and sends no write",
               first.get("deleted") is False and first.get("confirmation_required") == "pinned_forget"
               and first.get("fact_id") == t1 and len(self.sent) == before, first)
        note_turn_completed()
        out = await tool("forget", self.forms["upper"](t1), confirm_token=first.get("confirm_token", ""))
        c.that(sec, "the same forget by another id form, with the token, succeeds and is confirmed",
               out.get("deleted") is True and out.get("fact_id") == t1
               and not {"confirmation_required", "partial", "error"} & set(out), out)
        c.that(sec, "the subgraph shows the pinned memory inactive",
               await self.state(t1) == {"active": False, "pinned": False}, await self.state(t1))

        forms = list(self.forms.items()) + [
            ("foreign", lambda fid: f"{OTHER}:{fid}"),
            ("foreign-upper", lambda fid: "0X" + OTHER[2:].upper() + ":" + fid),
        ]
        for op in ("forget", "unpin", "retype", "set_scope", "pin", "replace"):
            before, bad = len(self.sent), []
            for name, make in forms:
                out = await tool(op, make(MISSING))
                if not out.get("error"):
                    bad.append(f"{name}: no error")
            c.that(sec, f"{op} on a missing or foreign id returns an error ({len(forms)} id forms)",
                   not bad, bad)
            c.that(sec, f"{op} on a missing or foreign id sends no write ({len(forms)} id forms)",
                   len(self.sent) == before, self.sent[before:])

        # internal#778: a pinned memory is replaced only after the user confirms,
        # whichever id form names it. Before #874 the other forms read as not
        # pinned, so this gate let a replace through.
        for name, form in self.forms.items():
            before = len(self.sent)
            out = await remember("Lives in Faro", replaces=form(self.a_last))
            c.that(sec, f"remember with replaces=<pinned fact, {name} form> asks first and sends no write",
                   out.get("stored") is False
                   and out.get("confirmation_required") == "pinned_replace"
                   and out.get("fact_id") == self.a_last and len(self.sent) == before, out)
        c.that(sec, "the pinned fact is still active and pinned",
               await self.state(self.a_last) == {"active": True, "pinned": True},
               await self.state(self.a_last))

        # An ordinary memory is replaced without asking. Its text must stay far
        # from every pinned memory: under the real model "Lives in Faro" is a
        # near duplicate of the pinned "Lives in Porto" (cosine 0.86), so a
        # force-store of it asks first instead of storing.
        out = await remember("Rides a blue bicycle to work", force=True)
        bike = out.get("fact_id", "")
        stored = c.that(sec, "the memory to replace is stored",
                        out.get("stored") is True and uuid_ok(bike), out)
        if stored:
            c.that(sec, "it is indexed, active and not pinned",
                   await self.wait_indexed(bike)
                   and await self.state(bike) == {"active": True, "pinned": False},
                   await self.state(bike))
            out = await remember("Rides a red bicycle to work", replaces=self.forms["composite"](bike))
            c.that(sec, "remember with replaces=<composite id> stores the new fact and names the old one",
                   out.get("stored") is True and out.get("replaced_fact_id") == bike, out)
            c.that(sec, "the replaced fact is inactive",
                   await self.state(bike) == {"active": False, "pinned": False}, await self.state(bike))
        else:
            c.skip(sec, "the memory to replace was not stored")

    async def tidy(self) -> dict:
        """Forget every active fact of the throwaway vault: ``{id: active after}``."""
        left = await self.client.fetch_recent_facts(limit=50)
        for f in left:
            await self.client.forget(f["id"])
        return {f["id"]: (await self.state(f["id"]))["active"] for f in left}

    async def s9_tidy(self) -> None:
        c, sec = self.checks, "S9 tidy"
        left = await self.tidy()
        c.that(sec, "every fact left in the throwaway vault is inactive",
               bool(left) and not any(left.values()), left)
        c.that(sec, "the vault exports nothing", await self.client.export_all() == [])
        status = await self.client.status()
        c.note(sec, "writes", f"{len(self.sent)} UserOps sent; free_writes_used "
                              f"{self.quota_before} -> {status.free_writes_used}")


SECTIONS = ("s0_preflight", "s1_reads", "s2_pin_state", "s3_pin_guard", "s4_rewrites",
            "s5_refused", "s6_confirm", "s7_forget", "s8_tools", "s9_tidy")


async def amain(report_path: Optional[str]) -> int:
    global get_embedding
    tmp = isolate_env("fact-ids")
    install_logging()
    from totalreclaw.embedding import get_embedding as _get_embedding

    get_embedding = _get_embedding

    checks = Checks()
    run = Run(checks)
    report: dict = {"relay": STAGING_URL,
                    "started_utc": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())}
    timings: dict = {}
    code, started = 0, time.monotonic()   # 0 pass, 1 a failed check, 2 refused to write
    try:
        try:
            await run.open()
        except Exception as exc:            # noqa: BLE001 - recorded, nothing was written
            checks.that("setup", "the throwaway account is ready", False, exc)
            checks.aborted = True
        for name in SECTIONS:
            say(f"--- {name}")
            if code == 2 or checks.aborted:
                checks.skip(name, "an earlier section stopped the run")
                continue
            t0 = time.monotonic()
            try:
                await getattr(run, name)()
            except SystemExit as exc:           # the preflight refused to write
                checks.that(name, "billing resolves a staging DataEdge", False,
                            "refused before the first write")
                code = exc.code if isinstance(exc.code, int) else 2
            except Exception as exc:            # noqa: BLE001 - recorded, the run goes on
                checks.that(name, "the section ran to its end", False, exc)
                checks.aborted = True
            timings[name] = round(time.monotonic() - t0, 1)
        if code != 2 and run.client is not None and "s9_tidy" not in timings:
            # A stopped run must not leave test facts active on staging.
            say("--- tidy after a stopped run")
            _, exc = await outcome(run.tidy())
            if exc is not None:
                checks.that("tidy", "the facts left by the stopped run are forgotten", False, exc)
    finally:
        if run.client is not None:
            await outcome(run.client.close())
        if code != 2:
            code = 0 if checks.failed == 0 else 1
        leaks = scan_for_phrase(tmp)
        shutil.rmtree(tmp, ignore_errors=True)
        report.update({
            "subgraph": run.edge_version and f"DataEdge V{run.edge_version[1]}",
            "fact_id_shape": run.shape,
            "tier": run.tier,
            "userops_sent": len(run.sent),
            "passed": sum(1 for r in checks.rows if r.get("ok") is True),
            "failed": checks.failed,
            "seconds": round(time.monotonic() - started, 1),
            "section_seconds": timings,
            "phrase_scan_hits": leaks,
            "checks": checks.rows,
        })
        text = redact(json.dumps(report, indent=2, default=str))
        if report_path:
            Path(report_path).write_text(text + "\n", encoding="utf-8")
        else:
            say(text)
        if leaks:
            say("FAIL phrase words found in files under the temp HOME:", leaks)
            code = 99
        say(f"== {report['passed']} passed, {report['failed']} failed, {report['userops_sent']} UserOps, "
            f"{report['seconds']} s, exit {code}")
    return code


def main() -> int:
    parser = argparse.ArgumentParser(description="Staging E2E for fact ids on DataEdge V1 and V2.")
    parser.add_argument("--self-test", action="store_true",
                        help="prove the phrase redaction offline, with no network")
    parser.add_argument("--report", help="write the JSON report to this file")
    args = parser.parse_args()
    if args.self_test:
        return self_test()
    return asyncio.run(amain(args.report))


if __name__ == "__main__":
    sys.exit(main())
