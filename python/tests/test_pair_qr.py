"""Tests for the rc.5 QR encoder helpers in ``totalreclaw.pair.qr``.

Covers:
    * PNG encoding emits a valid PNG (magic-header bytes) and round-trips
      through a decoder (``pyzbar`` when installed; soft-skip otherwise).
    * Unicode encoding emits a non-empty block-character string that
      is a valid QR for the URL (checked structurally, not as a byte snapshot).
    * Oversized payloads raise ``QREncodeError``.
    * Non-string / empty payloads raise ``QREncodeError``.

Run with: ``pytest python/tests/test_pair_qr.py``
"""
from __future__ import annotations

import io

import pytest

from totalreclaw.pair.qr import QREncodeError, encode_png, encode_unicode

PNG_MAGIC = b"\x89PNG\r\n\x1a\n"

# A stable pair URL used for both PNG + Unicode tests. The exact shape
# matches what ``totalreclaw.hermes.pair_tool.pair`` assembles.
SAMPLE_URL = (
    "http://127.0.0.1:47321/pair/"
    "abc123def456abc123def456abc123de"
    "#pk=Nq7v3pQ8kL_wY1rZ-aXmPqT9yCvB6jH2kLgFeRzK"
)


# ---------------------------------------------------------------------------
# PNG
# ---------------------------------------------------------------------------

def test_encode_png_emits_valid_png_header():
    png = encode_png(SAMPLE_URL)
    assert png.startswith(PNG_MAGIC), f"expected PNG magic, got {png[:8]!r}"
    # Sanity: a 25x25-module QR at box_size=10 border=4 is roughly
    # 330x330 pixels — well above 300 bytes and well below 10 KiB.
    assert 500 < len(png) < 10_000, f"PNG size {len(png)} out of range"


def test_encode_png_round_trips_via_pyzbar():
    """Decode the PNG back to the URL. Soft-skips if pyzbar/libzbar are
    not installed (the dev extra declares both)."""
    try:
        from pyzbar.pyzbar import decode as zbar_decode
        from PIL import Image
    except (ImportError, OSError) as err:  # pragma: no cover — env-dependent
        pytest.skip(f"pyzbar/Pillow not available: {err}")

    png = encode_png(SAMPLE_URL)
    img = Image.open(io.BytesIO(png))
    decoded = zbar_decode(img)
    assert decoded, "pyzbar returned no decode results"
    payload = decoded[0].data.decode("utf-8")
    assert payload == SAMPLE_URL, f"round-trip mismatch: {payload!r}"


def test_encode_png_respects_box_size_and_border():
    small = encode_png(SAMPLE_URL, box_size=4, border=2)
    big = encode_png(SAMPLE_URL, box_size=12, border=4)
    assert len(big) > len(small), "bigger box_size should yield larger PNG"


# ---------------------------------------------------------------------------
# Unicode
# ---------------------------------------------------------------------------

def test_encode_unicode_uses_block_chars():
    s = encode_unicode(SAMPLE_URL)
    assert s, "unicode QR must not be empty"
    assert any(ch in s for ch in "█▀▄"), (
        "expected at least one block-glyph (qrcode.print_ascii output). "
        f"First 120 chars: {s[:120]!r}"
    )
    # Should be multi-line (23 lines for a ~25-module QR with border=2).
    assert s.count("\n") >= 10, f"expected >=10 newlines, got {s.count(chr(10))}"


def _glyphs_to_modules(text: str):
    """Parse the half-block rendering back into a grid of modules
    (True = dark). ``print_ascii(invert=False)`` draws a dark module as
    a filled block (``█``) and a light module as a blank."""
    rows = []
    for line in text.rstrip("\n").split("\n"):
        top, bot = [], []
        for ch in line:
            dark_top, dark_bot = {
                "█": (True, True),
                "▀": (True, False),
                "▄": (False, True),
                " ": (False, False),
                "\xa0": (False, False),  # NBSP is the light module in qrcode's output; plain space kept for safety
            }[ch]
            top.append(dark_top)
            bot.append(dark_bot)
        rows.append(top)
        rows.append(bot)
    return rows


def test_encode_unicode_is_a_valid_qr_for_the_url():
    """The terminal QR must carry the URL, with a quiet zone, whatever
    mask pattern the installed ``qrcode`` picks. Do NOT pin a byte
    snapshot: qrcode 8.3 changed mask selection (same data, different
    but equally valid pattern), which broke the old golden file."""
    import qrcode

    border = 2
    rows = _glyphs_to_modules(encode_unicode(SAMPLE_URL, border=border))
    # Production (hermes/pair_tool.py) calls encode_unicode(url) with no
    # arguments: pin the default quiet zone to the 2 checked here.
    assert encode_unicode(SAMPLE_URL) == encode_unicode(SAMPLE_URL, border=border)

    # Reference matrix from the library with the same settings. An odd
    # module count is padded with one light row by print_ascii.
    qr = qrcode.QRCode(
        version=None,
        error_correction=qrcode.ERROR_CORRECT_M,
        box_size=1,
        border=border,
    )
    qr.add_data(SAMPLE_URL)
    qr.make(fit=True)
    ref = qr.get_matrix()
    assert len(rows) in (len(ref), len(ref) + 1)
    for r_actual, r_ref in zip(rows, ref):
        assert r_actual == [bool(v) for v in r_ref]
    if len(rows) > len(ref):
        assert not any(rows[-1])

    # Quiet zone: `border` light modules on every side.
    grid = rows[: len(ref)]  # drop the padding half-row
    n = len(grid[0])
    for r in grid[:border] + grid[-border:]:
        assert not any(r)
    for r in grid:
        assert not any(r[:border]) and not any(r[n - border:])

    # Finder patterns: 7x7 dark ring + 3x3 dark core at three corners.
    size = len(ref) - 2 * border
    for r0, c0 in ((0, 0), (0, size - 7), (size - 7, 0)):
        for dr in range(7):
            for dc in range(7):
                ring = dr in (0, 6) or dc in (0, 6)
                core = 2 <= dr <= 4 and 2 <= dc <= 4
                assert rows[border + r0 + dr][border + c0 + dc] == (ring or core)


def test_encode_unicode_round_trips_via_pyzbar():
    """Rasterise the glyph grid and decode it (soft-skips without
    pyzbar/libzbar/Pillow, like the PNG round-trip test)."""
    try:
        from pyzbar.pyzbar import decode as zbar_decode
        from PIL import Image
    except (ImportError, OSError) as err:  # pragma: no cover — env-dependent
        pytest.skip(f"pyzbar/Pillow not available: {err}")

    rows = _glyphs_to_modules(encode_unicode(SAMPLE_URL, border=4))
    scale = 8
    img = Image.new("L", (len(rows[0]) * scale, len(rows) * scale), 255)
    px = img.load()
    for y, row in enumerate(rows):
        for x, dark in enumerate(row):
            if dark:
                for dy in range(scale):
                    for dx in range(scale):
                        px[x * scale + dx, y * scale + dy] = 0
    decoded = zbar_decode(img)
    assert decoded, "pyzbar returned no decode results"
    assert decoded[0].data.decode("utf-8") == SAMPLE_URL


# ---------------------------------------------------------------------------
# Guardrails
# ---------------------------------------------------------------------------

def test_encode_png_rejects_oversized_url():
    # 2049-char URL deliberately exceeds the 2 KiB cap.
    oversized = "http://x/" + ("a" * 2050)
    with pytest.raises(QREncodeError, match="too large"):
        encode_png(oversized)


def test_encode_unicode_rejects_oversized_url():
    oversized = "http://x/" + ("a" * 2050)
    with pytest.raises(QREncodeError, match="too large"):
        encode_unicode(oversized)


def test_encode_png_rejects_empty():
    with pytest.raises(QREncodeError, match="empty"):
        encode_png("")


def test_encode_unicode_rejects_empty():
    with pytest.raises(QREncodeError, match="empty"):
        encode_unicode("")


def test_encode_png_rejects_non_string():
    with pytest.raises(QREncodeError, match="must be a string"):
        encode_png(None)  # type: ignore[arg-type]


def test_encode_unicode_rejects_non_string():
    with pytest.raises(QREncodeError, match="must be a string"):
        encode_unicode(12345)  # type: ignore[arg-type]
