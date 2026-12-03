#!/usr/bin/env python3
"""lp3read: an independent reader of language pack format 3.

Written from the specification alone (``packages/language-pack-v3/spec/``): ``container.md``, ``ids.md``,
``catalog.md``, ``transfer.md``, ``cddl/`` and ``tests/README.md``. It has not seen the TypeScript reader.

    python lp3read.py <file>

(a file whose name ends ``.basemap`` or ``.roads`` is a complement of kind ``basemap`` or ``roads``, catalog.md, and is read as one) prints the reader output of the file as the canonical text of ``tests/README.md`` and exits 0, or prints
``{"error": "<code>"}`` and exits 1 when the file is rejected (2: the file cannot be read; 3: an unexpected exception,
a bug of this reader and not a verdict on the file).

As a library: ``read_file(data) -> dict`` (the reader output, or ``{"error": code}``), ``canonical_text(obj)``
(the indented text the ``*.expected.json`` files hold) and ``compact_text(obj)`` (the canonical text without
whitespace).

Only the standard library is needed. The CBOR decoder is written here rather than taken from ``cbor2`` because the
specification makes a reader reject indefinite lengths, floats, tags, ``null`` and ``undefined`` and limits the nesting
to 64 levels, and a general decoder hides tags (a bignum tag comes back as an ``int``) and recurses without a limit. ``cbor2`` is used by the
tests, to build files and to check this decoder against it.
"""
from __future__ import annotations

import hashlib
import json
import re
import sys
import zlib
from importlib import util as _util
from pathlib import Path as _Path

# ed25519.py sits beside this file. It is loaded by its path: under ``python -I`` the script's folder is not on sys.path.
_spec = _util.spec_from_file_location("lp3_ed25519", _Path(__file__).resolve().with_name("ed25519.py"))
ed25519 = _util.module_from_spec(_spec)
_spec.loader.exec_module(ed25519)

MAX_INT = 2**53 - 1
MAGIC = bytes([0x89, 0x54, 0x4C, 0x50])
MAX_HEADER = 65536
MAX_LEN = 67108864
MAX_DEPTH = 64

CLASSES = ("catalog", "xmap", "map", "xtopics", "topics", "aligned", "book", "orig", "art", "lex", "obs", "gen", "obsimg")
KINDS = ("chapter", "verse", "open", "close")
BOOKS = (
    "gen exo lev num deu jos jdg rut 1sa 2sa 1ki 2ki 1ch 2ch ezr neh est job psa pro ecc sng isa jer lam ezk dan hos "
    "jol amo oba jon mic nam hab zep hag zec mal mat mrk luk jhn act rom 1co 2co gal eph php col 1th 2th 1ti 2ti tit "
    "phm heb jas 1pe 2pe 1jn 2jn 3jn jud rev"
).split()
BOOK_NUMBER = {code: i + 1 for i, code in enumerate(BOOKS)}
ROLES = ("intro", "definition", "facts", "translation-suggestions", "examples", "strategies", "description",
         "reason", "bible-references", "word-data", "unknown")

# What a phase 2 reader knows: every table of cddl/<class>.cddl, at version 1, but ``topics`` and ``numbering``
# of the maps ("gen" has none).
KNOWN_TABLES = {
    "book": {"strings", "texts", "align", "notes", "questions", "links", "quotes"},
    "orig": {"words", "text", "macula"},
    "art": {"articles"},
    "lex": {"entries"},
    "obs": {"strings", "stories", "notes", "questions", "links", "study-notes", "study-questions", "tf-parts", "tf-questions",
            "tf-terms", "tf-shared", "tf-frames", "tf-framework"},
    "obsimg": {"frames", "meta"},
    "catalog": {"about", "resources", "segments", "units", "requires", "complements"},
    "map": {"books", "names", "subtitles", "coverage", "usage", "obs"},
    "xmap": {"coverage", "strong", "concepts", "links", "notes", "relations", "aliases", "strongs"},
    "xtopics": {"coverage", "topics", "relations", "strongs", "occurrences", "ranges", "chunks", "obs-frames", "gender", "geo", "routes"},
    "topics": {"names", "local", "coverage", "people", "places"},
    "aligned": {"keys", "strongs", "data"},
}
REQUIRED_TABLES = {
    "book": {"strings", "texts"},
    "orig": {"words", "text"},
    "art": {"articles"},
    "lex": {"entries"},
    "obs": {"strings", "stories"},
    "obsimg": {"frames", "meta"},
    "catalog": {"about", "resources", "segments", "units"},
    "aligned": {"keys", "strongs", "data"},
}
# map and xmap: the required tables depend on the segment being a core or a part (see ``required_tables``)
REQUIRED_MAP_CORE = {"map": {"books", "names", "coverage"}, "xmap": {"coverage", "strong", "concepts"},
                     "xtopics": {"coverage", "topics", "occurrences"}, "topics": {"names", "coverage"}}
REQUIRED_MAP_PART = {"map": set(), "xmap": {"strong"}, "xtopics": {"occurrences"}, "topics": set()}
KNOWN_VERSION = 1
# Tables a reader knows at more than version 1 (a table not listed is known at KNOWN_VERSION only).
KNOWN_VERSIONS = {("orig", "macula"): (1, 2)}

_TABLE_NAME = re.compile(r"[a-z][a-z0-9-]*")
_BOOK_CODE = re.compile(r"[0-9a-z]{3}")
_LEX_GROUP = re.compile(r"[GH][0-9]+")
_STRONG = re.compile(r"([GH])([0-9]+)[A-Za-z]*")


class LP3Error(Exception):
    """A rejected file. ``code`` is one of the codes of container.md and transfer.md."""

    def __init__(self, code: str):
        super().__init__(code)
        self.code = code


def _fail(code: str):
    raise LP3Error(code)


def _bad():
    raise LP3Error("E_BODY")


# ---------------------------------------------------------------------------------------------------------------
# CBOR (RFC 8949), strict as container.md says ("What a reader accepts"): no indefinite lengths, floats, tags, null,
# undefined or other simple values (only false and true); text must be valid UTF-8; map keys are text and not repeated;
# nesting at most 64 levels. Integers not in their shortest form and map keys not sorted are accepted.
# ---------------------------------------------------------------------------------------------------------------


class _Malformed(Exception):
    pass


class _TooDeep(Exception):
    pass


class _Decoder:
    def __init__(self, buf: bytes):
        self.b = buf
        self.i = 0

    def take(self, n: int) -> bytes:
        if n > len(self.b) - self.i:
            raise _Malformed("cut short")
        s = self.b[self.i:self.i + n]
        self.i += n
        return s

    def head(self):
        """Returns (major, argument). Indefinite lengths (additional information 31) are rejected."""
        if self.i >= len(self.b):
            raise _Malformed("cut short")
        ib = self.b[self.i]
        self.i += 1
        major, info = ib >> 5, ib & 31
        if info < 24:
            return major, info
        if 24 <= info <= 27:
            return major, int.from_bytes(self.take(1 << (info - 24)), "big")
        raise _Malformed("indefinite length or reserved additional information")

    def item(self, depth: int):
        if self.i < len(self.b) and self.b[self.i] >> 5 == 7:
            info = self.b[self.i] & 31
            self.i += 1
            if info == 20:
                return False
            if info == 21:
                return True
            raise _Malformed("float, null, undefined, simple value or break")
        major, arg = self.head()
        if major == 0:
            return arg
        if major == 1:
            return -1 - arg
        if major == 6:
            raise _Malformed("tag")
        if major in (2, 3):
            raw = self.take(arg)
            if major == 2:
                return bytes(raw)
            try:
                return raw.decode("utf-8")
            except UnicodeDecodeError:
                raise _Malformed("invalid UTF-8") from None
        # arrays and maps
        if depth + 1 > MAX_DEPTH:
            raise _TooDeep()
        if arg > len(self.b) - self.i:
            raise _Malformed("cut short")
        if major == 4:
            return [self.item(depth + 1) for _ in range(arg)]
        out = {}
        for _ in range(arg):
            k = self.item(depth + 1)
            if type(k) is not str or k in out:
                raise _Malformed("map key")
            out[k] = self.item(depth + 1)
        return out


def _cbor_one(buf: bytes):
    """One CBOR item that is exactly all of ``buf``. Raises _Malformed or _TooDeep."""
    d = _Decoder(buf)
    v = d.item(0)
    if d.i != len(buf):
        raise _Malformed("bytes after the item")
    return v


def _ints_in_range(v) -> bool:
    stack = [v]
    while stack:
        x = stack.pop()
        if type(x) is int:
            if x > MAX_INT or x < -MAX_INT:
                return False
        elif type(x) is list:
            stack.extend(x)
        elif type(x) is dict:
            stack.extend(x.values())
    return True


# ---------------------------------------------------------------------------------------------------------------
# Small type tests. ``bool`` is an ``int`` in Python, so every test looks at the exact type.
# ---------------------------------------------------------------------------------------------------------------


def is_uint(x) -> bool:
    return type(x) is int and x >= 0


def is_str(x) -> bool:
    return type(x) is str


def is_bool(x) -> bool:
    return type(x) is bool


def is_bytes(x, n: int | None = None) -> bool:
    return type(x) is bytes and (n is None or len(x) == n)


def is_strlist(x) -> bool:
    return type(x) is list and all(type(s) is str for s in x)


def is_pair_strs(x) -> bool:
    return type(x) is list and len(x) == 2 and all(type(s) is str for s in x)


def deep_equal(a, b) -> bool:
    """Equality that does not take True for 1."""
    if type(a) is not type(b):
        return False
    if type(a) is list:
        return len(a) == len(b) and all(deep_equal(x, y) for x, y in zip(a, b))
    if type(a) is dict:
        return a.keys() == b.keys() and all(deep_equal(a[k], b[k]) for k in a)
    return a == b


def jsonable(v):
    """The value as the reader output holds it: byte strings in lowercase hex."""
    if type(v) is bytes:
        return v.hex()
    if type(v) is list:
        return [jsonable(x) for x in v]
    if type(v) is dict:
        return {k: jsonable(x) for k, x in v.items()}
    return v


# ---------------------------------------------------------------------------------------------------------------
# Column encodings (container.md). Every defect is E_BODY.
# ---------------------------------------------------------------------------------------------------------------


def uvarints(b) -> list[int]:
    if not is_bytes(b):
        _bad()
    out = []
    i, n = 0, len(b)
    while i < n:
        v = 0
        for k in range(8):
            if i >= n:
                _bad()                      # cut short
            byte = b[i]
            i += 1
            v |= (byte & 0x7F) << (7 * k)
            if not byte & 0x80:
                if k > 0 and byte == 0:
                    _bad()                  # not minimal
                break
        else:
            _bad()                          # longer than 8 bytes
        if v > MAX_INT:
            _bad()
        out.append(v)
    return out


def unzigzag(u: int) -> int:
    return (u >> 1) if u % 2 == 0 else -((u + 1) >> 1)


def svarints(b) -> list[int]:
    return [unzigzag(u) for u in uvarints(b)]


def deltas(b, lo: int = 0, hi: int = MAX_INT) -> list[int]:
    """The values a ``deltas`` column adds up to; each must be in lo..hi."""
    out, cur = [], 0
    for d in svarints(b):
        cur += d
        if cur < lo or cur > hi:
            _bad()
        out.append(cur)
    return out


def bits(b, n: int) -> list[bool]:
    if not is_bytes(b) or len(b) != (n + 7) // 8:
        _bad()
    if n % 8 and b[-1] >> (n % 8):
        _bad()                              # an unused bit is set
    return [bool((b[i >> 3] >> (i & 7)) & 1) for i in range(n)]


def texts_column(col) -> list[str]:
    if type(col) is not dict or not is_bytes(col.get("utf8")) or "len" not in col:
        _bad()
    lens = uvarints(col["len"])
    raw = col["utf8"]
    if sum(lens) != len(raw):
        _bad()
    out, at = [], 0
    for n in lens:
        try:
            out.append(raw[at:at + n].decode("utf-8"))
        except UnicodeDecodeError:
            _bad()
        at += n
    return out


def decode_column(col, n: int, strings: list[str] | None = None, allow_flags: bool = True) -> list:
    """The value of each of ``n`` rows: text, bool or None (the row lacks the value)."""
    if type(col) is not dict:
        _bad()
    kinds = [k for k in ("strings", "texts", "flags", "uints") if k in col]
    if len(kinds) != 1:
        _bad()
    kind = kinds[0]
    if kind == "flags" and not allow_flags:
        _bad()
    if "has" in col:
        has = bits(col["has"], n)
        m = sum(has)
    else:
        has = None
        m = n
    if kind == "strings":
        nums = uvarints(col["strings"])
        if len(nums) != m:
            _bad()
        if strings is None:
            _bad()
        if any(x >= len(strings) for x in nums):
            _bad()
        vals = [strings[x] for x in nums]
    elif kind == "texts":
        vals = texts_column(col["texts"])
        if len(vals) != m:
            _bad()
    elif kind == "flags":
        vals = bits(col["flags"], m)
    else:
        nums = uvarints(col["uints"])
        if len(nums) != m:
            _bad()
        vals = [str(x) for x in nums]
    if has is None:
        return vals
    out, it = [], iter(vals)
    for present in has:
        out.append(next(it) if present else None)
    return out


# ---------------------------------------------------------------------------------------------------------------
# A parsed segment (container.md, steps 1 to 4 of the order of checks)
# ---------------------------------------------------------------------------------------------------------------


class Segment:
    def __init__(self, id_hex, h, t, skip, ulen=MAX_LEN):
        self.id = id_hex
        self.ulen = ulen
        self.h = h
        self.t = t
        self.skip = skip
        self.cls = h["class"]
        self.file_header = None             # the file header (the CBOR map of the H bytes), for ``sig``

    def has(self, name: str) -> bool:
        """The table is in the file and this reader reads it."""
        return name in self.h["tables"] and name not in self.skip

    def table(self, name: str):
        return self.t[name] if self.has(name) else None

    def res_key(self, index) -> str:
        res = self.h.get("res")
        if not is_uint(index) or res is None or index >= len(res):
            _bad()
        return res[index][0]


def _check_fixed(data: bytes, kinds: tuple) -> int:
    """Step 1: each fixed byte as soon as it is present. Returns the kind."""
    for i, b in enumerate(MAGIC):
        if len(data) > i and data[i] != b:
            _fail("E_MAGIC")
    if len(data) > 4 and data[4] != 3:
        _fail("E_VERSION")
    if len(data) > 6 and data[6] not in kinds:
        _fail("E_KIND")
    if len(data) < 12:
        _fail("E_TRUNCATED")
    return data[6]


def _validate_logical_header(h) -> None:
    """The general shape of the body's ``h`` (E_BODY)."""
    if type(h) is not dict:
        _bad()
    if h.get("class") not in CLASSES:
        _bad()
    if not is_uint(h.get("v")):
        _bad()
    tables = h.get("tables")
    if type(tables) is not dict:
        _bad()
    for name, entry in tables.items():
        if not _TABLE_NAME.fullmatch(name):
            _bad()
        if type(entry) is not list or len(entry) != 2 or not is_uint(entry[0]) or not is_bool(entry[1]):
            _bad()
    for key in ("lang", "book", "part", "group"):
        if key in h and not is_str(h[key]):
            _bad()
    if "orig" in h and not is_pair_strs(h["orig"]):
        _bad()
    if "res" in h:
        r = h["res"]
        if type(r) is not list or not all(is_pair_strs(x) for x in r):
            _bad()


def required_tables(cls: str, h: dict) -> set:
    """The tables the schema of the class requires. A map or an xmap differs between its core and its parts."""
    if cls in REQUIRED_MAP_CORE:
        return REQUIRED_MAP_CORE[cls] if h.get("part") == "core" else REQUIRED_MAP_PART[cls]
    return REQUIRED_TABLES[cls]


def parse_segment(data: bytes, expect_id: bytes | None = None, must_class: str | None = None) -> Segment:
    """A segment file up to and including E_TABLE (container.md, steps 1 to 4); step 5 is ``decode_segment``.

    ``must_class`` is the class the body's ``h`` must have (a catalog inside a transfer file): another class is
    E_BODY, as part of the general shape of the body (after E_ID, before E_HMISMATCH).
    """
    _check_fixed(data, (1,))
    hlen = int.from_bytes(data[8:12], "big")
    # step 2
    if hlen > MAX_HEADER:
        _fail("E_LIMIT")
    if len(data) < 12 + hlen:
        _fail("E_TRUNCATED")
    try:
        header = _cbor_one(data[12:12 + hlen])
    except _TooDeep:
        _fail("E_LIMIT")
    except _Malformed:
        _fail("E_HEADER")
    if type(header) is not dict:
        _fail("E_HEADER")
    if not _ints_in_range(header):
        _fail("E_HEADER")                   # one range for every integer, also in keys this reader does not know
    hh = header.get("h")
    codec, clen, ulen, id_ = header.get("codec"), header.get("clen"), header.get("ulen"), header.get("id")
    if type(hh) is not dict or not is_str(codec) or not is_uint(clen) or not is_uint(ulen) or not is_bytes(id_, 32):
        _fail("E_HEADER")
    # step 3
    if clen > MAX_LEN or ulen > MAX_LEN:
        _fail("E_LIMIT")
    if len(data) < 12 + hlen + clen:
        _fail("E_TRUNCATED")
    if len(data) > 12 + hlen + clen:
        _fail("E_TRAILING")
    # step 4
    if codec != "deflate-raw":
        _fail("E_CODEC")
    compressed = data[12 + hlen:]
    inflater = zlib.decompressobj(-15)
    try:
        body = inflater.decompress(compressed, ulen + 1)
    except zlib.error:
        _fail("E_INFLATE")
    if len(body) != ulen or not inflater.eof or inflater.unused_data or inflater.unconsumed_tail:
        _fail("E_INFLATE")
    digest = hashlib.sha256(body).digest()
    if digest != id_ or (expect_id is not None and digest != expect_id):
        _fail("E_ID")
    try:
        doc = _cbor_one(body)
    except _TooDeep:
        _fail("E_LIMIT")
    except _Malformed:
        _bad()
    if type(doc) is not dict or "h" not in doc or "t" not in doc:
        _bad()
    if not _ints_in_range(doc):
        _bad()
    h, t = doc["h"], doc["t"]
    _validate_logical_header(h)
    if type(t) is not dict or t.keys() != h["tables"].keys():
        _bad()
    if must_class is not None and h["class"] != must_class:
        _bad()
    if not deep_equal(h, hh):
        _fail("E_HMISMATCH")
    cls = h["class"]
    if cls not in KNOWN_TABLES:
        _fail("E_TABLE")                    # gen: this reader knows no table of it
    schema_required = required_tables(cls, h)
    skip = set()
    for name, (version, required) in h["tables"].items():
        known = name in KNOWN_TABLES[cls] and version in KNOWN_VERSIONS.get((cls, name), (KNOWN_VERSION,))
        if known:
            continue
        if required or name in schema_required:
            _fail("E_TABLE")
        skip.add(name)
    seg = Segment(digest.hex(), h, t, skip, ulen)
    seg.file_header = header
    return seg


# ---------------------------------------------------------------------------------------------------------------
# Shared pieces of the classes
# ---------------------------------------------------------------------------------------------------------------


def _need(m, key, test):
    if type(m) is not dict or key not in m or not test(m[key]):
        _bad()
    return m[key]


def _opt(m, key, test):
    """The value of an optional key, or None when the key is absent."""
    if key not in m:
        return None
    if not test(m[key]):
        _bad()
    return m[key]


def _header_needs(p: Segment, *keys: str, nonempty_res: bool = False) -> None:
    h = p.h
    for key in keys:
        if key not in h:
            _bad()
    if "book" in keys and not _BOOK_CODE.fullmatch(h["book"]):
        _bad()
    if nonempty_res and (not isinstance(h.get("res"), list) or len(h["res"]) == 0):
        _bad()
    if h["v"] != 1:
        _bad()


def _strtab(x) -> list[str]:
    if not is_strlist(x):
        _bad()
    return x


def _events(ev, npieces: int, arg_of) -> list:
    nums = uvarints(ev)
    if len(nums) % 3:
        _bad()
    out, pos = [], 0
    for i in range(0, len(nums), 3):
        pos += nums[i]
        if pos > npieces:
            _bad()
        code, arg = nums[i + 1], nums[i + 2]
        if code > 3:
            _bad()
        if code == 3:
            if arg != 0:
                _bad()
            text = ""
        else:
            text = arg_of(arg)
        out.append([pos, KINDS[code], text])
    return out


def _attrs(attrs, nevents: int) -> list:
    if type(attrs) is not list:
        _bad()
    out, seen = [], set()
    for pair in attrs:
        if type(pair) is not list or len(pair) != 2 or not is_uint(pair[0]) or type(pair[1]) is not dict:
            _bad()
        if pair[0] >= nevents or pair[0] in seen:
            _bad()
        if not all(is_str(v) for v in pair[1].values()):
            _bad()
        seen.add(pair[0])
        out.append([pair[0], dict(pair[1])])
    out.sort(key=lambda pr: pr[0])
    return out


def _ranges(r, n: int) -> list[tuple[int, int]]:
    if type(r) is not dict or "from" not in r or "span" not in r:
        _bad()
    starts = deltas(r["from"])
    spans = uvarints(r["span"])
    if len(starts) != n or len(spans) != n:
        _bad()
    out = []
    for a, s in zip(starts, spans):
        if a + s > MAX_INT:
            _bad()
        out.append((a, a + s))
    return out


def canonical_ref(first: int, last: int, book: int | None) -> str | None:
    """The canonical text of a range of verse ids (ids.md), or None when it has none."""
    if book is None or first // 1000000 != book or last // 1000000 != book or first > last:
        return None
    c1, v1 = (first // 1000) % 1000, first % 1000
    c2, v2 = (last // 1000) % 1000, last % 1000
    if first == last:
        if c1 == 0:
            return "front:intro" if v1 == 0 else None
        if v1 == 0:
            return f"{c1}:intro"
        return f"{c1}:{v1}"
    if 0 in (c1, v1, c2, v2):
        return None
    if c1 == c2:
        return f"{c1}:{v1}-{v2}"
    return f"{c1}:{v1}-{c2}:{v2}"


def _ids(idc, n: int, strings: list[str]) -> list[str]:
    if type(idc) is not dict:
        _bad()
    if ("ascii4" in idc) == ("strings" in idc):
        _bad()
    if "ascii4" in idc:
        raw = idc["ascii4"]
        if not is_bytes(raw) or len(raw) != 4 * n or any(b > 127 for b in raw):
            _bad()
        return [raw[4 * i:4 * i + 4].decode("ascii") for i in range(n)]
    nums = uvarints(idc["strings"])
    if len(nums) != n or any(x >= len(strings) for x in nums):
        _bad()
    return [strings[x] for x in nums]


def _ref_text(entries, n: int) -> dict[int, str]:
    if type(entries) is not list:
        _bad()
    out = {}
    for e in entries:
        if type(e) is not list or len(e) != 2 or not is_uint(e[0]) or not is_str(e[1]):
            _bad()
        if e[0] >= n or e[0] in out:
            _bad()
        out[e[0]] = e[1]
    return out


def _common_rows(tab, strings: list[str], ulen: int):
    """The parts of a table of helps that books and OBS share. Returns (n, ids, concepts, cols, ref_text)."""
    if type(tab) is not dict:
        _bad()
    n = _need(tab, "n", is_uint)
    if n > ulen:
        _bad()                              # a reader allocates no more rows than the body has bytes
    ids = _ids(tab.get("id"), n, strings)
    concept = None
    if "concept" in tab:
        concept = decode_column(tab["concept"], n, strings, allow_flags=False)
    cols_in = _need(tab, "cols", lambda x: type(x) is dict)
    cols = {name: decode_column(c, n, strings) for name, c in cols_in.items()}
    ref_text = _ref_text(tab["refText"], n) if "refText" in tab else {}
    rows = []
    for i in range(n):
        row = {"id": ids[i]}
        if concept is not None and concept[i] is not None:
            row["concept"] = concept[i]
        row["cols"] = {name: vals[i] for name, vals in cols.items() if vals[i] is not None}
        rows.append(row)
    return n, rows, ref_text


# ---------------------------------------------------------------------------------------------------------------
# book
# ---------------------------------------------------------------------------------------------------------------


def _decode_book_text(p: Segment, tx, strings: list[str]):
    if type(tx) is not dict:
        _bad()
    res = p.res_key(_need(tx, "res", is_uint))
    tok = uvarints(_need(tx, "tok", is_bytes))
    pieces = []
    for x in tok:
        if x // 2 >= len(strings):
            _bad()
        pieces.append([strings[x // 2], x % 2 == 1])

    def arg_of(a):
        if a >= len(strings):
            _bad()
        return strings[a]

    events = _events(_need(tx, "ev", is_bytes), len(pieces), arg_of)
    out = {"res": res, "pieces": pieces, "events": events}
    if "attrs" in tx:
        attrs = _attrs(tx["attrs"], len(events))
        if attrs:
            out["attrs"] = attrs
    return out, sum(1 for pc in pieces if pc[1])


def _decode_align(al, nwords: int):
    if type(al) is not dict:
        _bad()
    nums = uvarints(_need(al, "words", is_bytes))
    at, last, words = 0, 0, []
    for _ in range(nwords):
        if at >= len(nums):
            _bad()
        k = nums[at]
        at += 1
        if k > len(nums) - at:
            _bad()
        lst = []
        for _ in range(k):
            last += unzigzag(nums[at])
            at += 1
            if last < 0 or last > MAX_INT:
                _bad()
            lst.append(last)
        words.append(lst)
    if at != len(nums):
        _bad()
    missing = []
    if "missing" in al:
        if type(al["missing"]) is not list:
            _bad()
        for e in al["missing"]:
            if (type(e) is not list or len(e) != 4 or not is_uint(e[0]) or not is_uint(e[1]) or not is_str(e[2])
                    or not is_uint(e[3]) or e[0] >= nwords):
                _bad()
            missing.append(list(e))
    return words, missing


def _decode_quotes(q, name: str, nrows: int, rows: list) -> None:
    """Adds ``quote``, ``quoteKinds`` and ``quoteMissing`` to the rows of the table ``name``."""
    if type(q) is not dict or name not in q:
        return
    qp = q[name]
    if type(qp) is not dict:
        _bad()
    counts = uvarints(_need(qp, "n", is_bytes))
    if len(counts) != nrows:
        _bad()
    total = sum(counts)
    values = deltas(_need(qp, "pos", is_bytes))
    if len(values) != total:
        _bad()
    starts, acc = [], 0
    for c in counts:
        starts.append(acc)
        acc += c
    for i, row in enumerate(rows):
        row["quote"] = [v - 1 for v in values[starts[i]:starts[i] + counts[i]]]
    used = set()

    def piece_ok(row, piece):
        if not is_uint(row) or not is_uint(piece) or row >= nrows or piece >= counts[row]:
            _bad()
        if values[starts[row] + piece] != 0 or (row, piece) in used:
            _bad()
        used.add((row, piece))

    kinds, missing = qp.get("kinds", []), qp.get("missing", [])
    if type(kinds) is not list or type(missing) is not list:
        _bad()
    for e in kinds:
        if type(e) is not list or len(e) != 3 or not is_str(e[2]):
            _bad()
        piece_ok(e[0], e[1])
        rows[e[0]].setdefault("quoteKinds", []).append([e[1], e[2]])
    for e in missing:
        if type(e) is not list or len(e) != 5 or not is_uint(e[2]) or not is_str(e[3]) or not is_uint(e[4]):
            _bad()
        piece_ok(e[0], e[1])
        rows[e[0]].setdefault("quoteMissing", []).append([e[1], e[2], e[3], e[4]])
    # every -1 is in exactly one of the two lists (each listed piece is a -1 and is listed once: see piece_ok)
    if sum(1 for v in values if v == 0) != len(used):
        _bad()


def _decode_book_helps(p: Segment, name: str, strings: list[str], book: int | None) -> dict:
    tab = p.table(name)
    if type(tab) is not dict:
        _bad()
    res = p.res_key(_need(tab, "res", is_uint))
    n, rows, ref_text = _common_rows(tab, strings, p.ulen)
    ranges = _ranges(tab.get("ref"), n)
    out_rows = []
    for i, row in enumerate(rows):
        first, last = ranges[i]
        text = ref_text.get(i)
        if text is None:
            text = canonical_ref(first, last, book)
            if text is None:
                _bad()
        full = {"id": row["id"], "ref": text, "from": first, "to": last}
        if "concept" in row:
            full["concept"] = row["concept"]
        full["cols"] = row["cols"]
        out_rows.append(full)
    return {"res": res, "rows": out_rows}


def _decode_book(p: Segment) -> dict:
    _header_needs(p, "lang", "book", "orig", "res", nonempty_res=True)
    for key in REQUIRED_TABLES["book"]:
        if key not in p.h["tables"]:
            _bad()
    strings = _strtab(p.t["strings"])
    texts_in = p.t["texts"]
    if type(texts_in) is not list:
        _bad()
    texts, nwords = [], []
    for tx in texts_in:
        out, w = _decode_book_text(p, tx, strings)
        texts.append(out)
        nwords.append(w)
    if p.has("align"):
        al = p.t["align"]
        if type(al) is not list or len(al) != len(texts):
            _bad()
        for i, entry in enumerate(al):
            words, missing = _decode_align(entry, nwords[i])
            if any(words) or missing:
                texts[i]["align"] = words
            if missing:
                texts[i]["alignMissing"] = missing
    out = {"texts": texts}
    book = BOOK_NUMBER.get(p.h["book"])
    helps = {}
    for name in ("notes", "questions", "links"):
        if p.has(name):
            helps[name] = _decode_book_helps(p, name, strings, book)
            out[name] = helps[name]
    if p.has("quotes"):
        q = p.t["quotes"]
        if type(q) is not dict:
            _bad()
        for name in ("notes", "links"):
            if name in helps:
                rows = helps[name]["rows"]
                _decode_quotes(q, name, len(rows), rows)
    return out


# ---------------------------------------------------------------------------------------------------------------
# orig
# ---------------------------------------------------------------------------------------------------------------


def _decode_orig(p: Segment) -> dict:
    _header_needs(p, "book", "orig")
    for key in REQUIRED_TABLES["orig"]:
        if key not in p.h["tables"]:
            _bad()
    words_in, text_in = p.t["words"], p.t["text"]
    if type(words_in) is not dict or type(text_in) is not dict:
        _bad()
    attrs_names = ("form", "lemma", "strong", "morph")
    tabs = {a: _strtab(words_in.get(a)) for a in attrs_names}
    cols_in = _need(words_in, "cols", lambda x: type(x) is dict)
    cols = {a: uvarints(cols_in.get(a)) for a in attrs_names}
    nwords = len(cols["form"])
    if any(len(c) != nwords for c in cols.values()):
        _bad()
    words = []
    for i in range(nwords):
        w = {}
        for a in attrs_names:
            x = cols[a][i]
            if x >= len(tabs[a]):
                _bad()
            w[a] = tabs[a][x]
        words.append(w)
    if "other" in words_in:
        other = words_in["other"]
        if type(other) is not list:
            _bad()
        seen = set()
        for e in other:
            if (type(e) is not list or len(e) != 2 or not is_uint(e[0]) or type(e[1]) is not dict
                    or not all(is_str(v) for v in e[1].values())):
                _bad()
            if e[0] >= nwords or e[0] in seen:
                _bad()
            seen.add(e[0])
            words[e[0]]["other"] = dict(e[1])
    seps = _strtab(text_in.get("seps"))
    tok = uvarints(_need(text_in, "tok", is_bytes))
    pieces, next_word = [], 0
    for x in tok:
        if x == 0:
            if next_word >= nwords:
                _bad()
            pieces.append([words[next_word]["form"], True])
            next_word += 1
        else:
            if x - 1 >= len(seps):
                _bad()
            pieces.append([seps[x - 1], False])
    if next_word != nwords:
        _bad()

    def arg_of(a):
        if a >= len(seps):
            _bad()
        return seps[a]

    events = _events(_need(text_in, "ev", is_bytes), len(pieces), arg_of)
    out = {"words": words, "pieces": pieces, "events": events}
    if "attrs" in text_in:
        attrs = _attrs(text_in["attrs"], len(events))
        if attrs:
            out["attrs"] = attrs
    if p.has("macula"):
        out["macula"] = _decode_macula(p, nwords_total=nwords)
    return out


def _decode_macula(p: Segment, nwords_total: int) -> dict:
    m = p.t["macula"]
    version = p.h["tables"]["macula"][0]
    if type(m) is not dict or not is_str(m.get("release")):
        _bad()
    mo = {"release": m["release"], "v": version}
    if version == 1:
        for key in ("trees", "referents"):
            if key in m:
                mo[key] = jsonable(m[key])
        return mo
    if "trees" in m:
        mo["trees"] = _macula_trees(m["trees"], nwords_total)
    if "referents" in m:
        mo["referents"] = _macula_referents(m["referents"], nwords_total)
    return mo


def _macula_trees(tr, n: int) -> list:
    if type(tr) is not dict:
        _bad()
    labels, pieces = _strtab(tr.get("labels")), _strtab(tr.get("pieces"))
    lo = deltas(_need(tr, "lo", is_bytes))
    span = uvarints(_need(tr, "span", is_bytes))
    nodes = _need(tr, "nodes", lambda x: type(x) is list and all(is_bytes(b) for b in x))
    if not len(lo) == len(span) == len(nodes):
        _bad()
    out = []
    for lo_i, span_i, raw in zip(lo, span, nodes):
        if span_i > n - 1 or lo_i > n - 1 - span_i:
            _bad()
        hi_i = lo_i + span_i
        nums = uvarints(raw)
        pos = 0

        def take():
            nonlocal pos
            if pos >= len(nums):
                _bad()                      # cut short
            pos += 1
            return nums[pos - 1]

        def node(level: int):
            if level > MAX_DEPTH:
                _bad()
            t = take()
            kind, k = t % 3, t // 3
            if kind == 0:
                if k >= len(labels):
                    _bad()
                count = take()
                if count == 0:
                    _bad()
                return [labels[k]] + [node(level + 1) for _ in range(count)]
            if level == 1:
                _bad()                      # the root must be a part
            position = lo_i + k
            if position > hi_i:
                _bad()
            if kind == 1:
                return position
            idx = take()
            if idx >= len(pieces):
                _bad()
            return [position, pieces[idx]]

        if not nums:
            _bad()
        tree = node(1)
        if pos != len(nums):
            _bad()                          # bytes left: a second root or leftovers
        out.append({"lo": lo_i, "hi": hi_i, "tree": tree})
    return out


def _macula_referents(rf, n: int) -> list:
    if type(rf) is not dict:
        _bad()
    ents = _need(rf, "ents", lambda x: type(x) is list and all(is_pair_strs(e) for e in x))
    kinds, pieces = _strtab(rf.get("kinds")), _strtab(rf.get("pieces"))
    cols_in = _need(rf, "cols", lambda x: type(x) is dict)
    cols = {c: uvarints(cols_in.get(c)) for c in ("word", "kind", "piece", "ent", "ch", "vs", "ante")}
    rows = len(cols["word"])
    if any(len(c) != rows for c in cols.values()):
        _bad()
    out, word = [], 0
    for i in range(rows):
        word += cols["word"][i]
        kind, piece, ent = cols["kind"][i], cols["piece"][i], cols["ent"][i]
        ch, vs, ante = cols["ch"][i], cols["vs"][i], cols["ante"][i]
        if (word >= n or kind >= len(kinds) or piece >= len(pieces) or ent >= len(ents)
                or ch == 0 or vs == 0 or ante > n):
            _bad()
        row = {"word": word, "kind": kinds[kind], "piece": pieces[piece], "form": ents[ent][0],
               "strong": ents[ent][1], "ch": ch, "vs": vs}
        if ante:
            row["ante"] = ante - 1
        out.append(row)
    return out


# ---------------------------------------------------------------------------------------------------------------
# art
# ---------------------------------------------------------------------------------------------------------------


def _decode_art(p: Segment) -> dict:
    _header_needs(p, "lang", "group", "res", nonempty_res=True)
    if "articles" not in p.h["tables"]:
        _bad()
    arts_in = p.t["articles"]
    if type(arts_in) is not list:
        _bad()
    out, ids = [], set()
    for a in arts_in:
        if type(a) is not dict:
            _bad()
        aid = _need(a, "id", is_str)
        if aid == "" or aid in ids:
            _bad()
        ids.add(aid)
        art = {"id": aid, "res": p.res_key(_need(a, "res", is_uint)), "title": _need(a, "title", is_str)}
        if _opt(a, "subtitle", is_str) is not None:
            art["subtitle"] = a["subtitle"]
        for key in ("related", "aliases"):
            if _opt(a, key, is_strlist) is not None:
                art[key] = a[key]
        secs_in = _need(a, "sections", lambda x: type(x) is list and len(x) > 0)
        sids, secs = set(), []
        for s in secs_in:
            if type(s) is not dict:
                _bad()
            sid = _need(s, "sid", is_str)
            if sid == "" or sid in sids:
                _bad()
            sids.add(sid)
            sec = {"sid": sid, "level": _need(s, "level", is_uint),
                   "role": _need(s, "role", lambda x: type(x) is str and x in ROLES),
                   "lang": _need(s, "lang", is_str), "md": _need(s, "md", is_str)}
            if _opt(s, "title", is_str) is not None:
                sec["title"] = s["title"]
            if _opt(s, "aliases", is_strlist) is not None:
                sec["aliases"] = s["aliases"]
            secs.append(sec)
        art["sections"] = secs
        out.append(art)
    return {"articles": out}


# ---------------------------------------------------------------------------------------------------------------
# lex
# ---------------------------------------------------------------------------------------------------------------


def _digits_value(digits: str) -> str:
    """The value of a string of ASCII digits as a digit string without leading zeros (no ``int()``: Python limits
    the digits it converts, and the text comes from the file)."""
    return digits.lstrip("0") or "0"


def _thousands(digits: str) -> str:
    """``n div 1000`` of the number written in ``digits``, as ``_digits_value``."""
    return _digits_value(digits[:-3])


def _decode_lex(p: Segment) -> dict:
    _header_needs(p, "lang", "group", "res", nonempty_res=True)
    group = _LEX_GROUP.fullmatch(p.h["group"])
    if not group:
        _bad()
    if "entries" not in p.h["tables"]:
        _bad()
    entries_in = p.t["entries"]
    if type(entries_in) is not list:
        _bad()
    out = []
    for e in entries_in:
        if type(e) is not dict:
            _bad()
        strong = _need(e, "strong", is_str)
        m = _STRONG.fullmatch(strong)
        if not m or m.group(1) != p.h["group"][0] or _thousands(m.group(2)) != _digits_value(p.h["group"][1:]):
            _bad()
        entry = {"res": p.res_key(_need(e, "res", is_uint)), "strong": strong, "lemma": _need(e, "lemma", is_str)}
        senses = []
        for s in _need(e, "senses", lambda x: type(x) is list):
            if type(s) is not dict:
                _bad()
            sense = {}
            for key in ("code", "definition", "domain", "domainCode", "comments", "etymology", "lang",
                        "definitionLang"):
                if _opt(s, key, is_str) is not None:
                    sense[key] = s[key]
            if _opt(s, "glosses", is_strlist) is not None:
                sense["glosses"] = s["glosses"]
            if "refs" in s:
                refs = s["refs"]
                if type(refs) is not list:
                    _bad()
                for r in refs:
                    if type(r) is not list or len(r) != 2 or not is_uint(r[0]) or not is_uint(r[1]) or r[0] > r[1]:
                        _bad()
                sense["refs"] = [list(r) for r in refs]
            senses.append(sense)
        entry["senses"] = senses
        for key in ("brief", "long", "source", "review"):
            if _opt(e, key, is_str) is not None:
                entry[key] = e[key]
        for key in ("pos", "notes"):
            if _opt(e, key, is_strlist) is not None:
                entry[key] = e[key]
        if _opt(e, "aramaic", is_bool) is not None:
            entry["aramaic"] = e["aramaic"]
        out.append(entry)
    return {"entries": out}


# ---------------------------------------------------------------------------------------------------------------
# obs
# ---------------------------------------------------------------------------------------------------------------


def _decode_obs_helps(p: Segment, name: str, strings: list[str]) -> dict:
    tab = p.table(name)
    if type(tab) is not dict:
        _bad()
    res = p.res_key(_need(tab, "res", is_uint))
    n, rows, ref_text = _common_rows(tab, strings, p.ulen)
    frames = uvarints(_need(tab, "frame", is_bytes))
    if len(frames) != n:
        _bad()
    seen = set()
    out = []
    for i, row in enumerate(rows):
        if row["id"] == "" or row["id"] in seen:
            _bad()
        seen.add(row["id"])
        fid = frames[i]
        if fid // 100 < 1 or fid // 100 > 50:
            _bad()                          # story outside 1..50 (the frame, fid mod 100, is always 0..99)
        text = ref_text.get(i)
        if text is None:
            story, frame = divmod(fid, 100)
            text = f"{story}:intro" if frame == 0 else f"{story}:{frame}"
        full = {"id": row["id"], "frame": text, "frameId": fid}
        if "concept" in row:
            full["concept"] = row["concept"]
        full["cols"] = row["cols"]
        out.append(full)
    return {"res": res, "rows": out}


# ---- the Five Movements tables (obs.cddl, "OBS Five Movements") ----

TF_PARTS = ("intro", "frames", "community", "m1", "m2", "drafting", "m3", "checking", "m4", "m5", "conclusion")
TF_LISTS = ("observation", "terms", "discourse", "theology", "journal")
TF_FIXED = TF_PARTS + TF_LISTS
TF_FRAMEWORK = ("m1", "m2", "m3", "m4", "m5", "overview")


def _tf_column(col, n: int, kind: str, may_have: bool) -> list:
    """A text or number column of the tf tables: only ``kind`` and ``has``; None for a row without a value."""
    if type(col) is not dict or any(k not in (kind, "has") for k in col) or kind not in col:
        _bad()
    if "has" in col:
        if not may_have:
            _bad()
        present = bits(col["has"], n)
        if all(present):
            _bad()                          # a "has" that is all ones
    else:
        present = [True] * n
    m = sum(present)
    if kind == "texts":
        vals = texts_column(col["texts"])
        if any(v == "" for v in vals):
            _bad()
    else:
        vals = uvarints(col["uints"])
    if len(vals) != m:
        _bad()
    it = iter(vals)
    return [next(it) if x else None for x in present]


def _tf_codes(x, fixed) -> list:
    if not is_strlist(x):
        _bad()
    last = -1
    for c in x:
        if c not in fixed or fixed.index(c) <= last:
            _bad()
        last = fixed.index(c)
    return list(x)


def _tf_head(p: Segment, name: str, nres: int):
    tab = p.table(name)
    if type(tab) is not dict:
        _bad()
    res = _need(tab, "res", is_uint)
    if res >= nres:
        _bad()
    n = _need(tab, "n", is_uint)
    if n > p.ulen:
        _bad()
    return tab, res, n


def _tf_uints(tab, key, n) -> list:
    v = uvarints(_need(tab, key, is_bytes))
    if len(v) != n:
        _bad()
    return v


def _tf_ref_text(tab, n) -> dict:
    out = {}
    if "refText" not in tab:
        return out
    items = tab["refText"]
    if type(items) is not list:
        _bad()
    last = -1
    for it in items:
        if type(it) is not list or len(it) != 2 or not is_uint(it[0]) or not is_str(it[1]):
            _bad()
        if it[0] >= n or it[0] <= last:
            _bad()
        last = it[0]
        out[it[0]] = it[1]
    return out


def _decode_obs_tf(p: Segment, stories: list):
    if not p.has("tf-parts"):
        return None
    nres = len(p.h["res"])
    P, res_i, n = _tf_head(p, "tf-parts", nres)
    coverage = uvarints(_need(P, "stories", is_bytes))
    last = 0
    for s in coverage:
        if s < 1 or s > 50 or s <= last:
            _bad()
        last = s
    cov = set(coverage)
    codes = _tf_codes(P.get("codes"), TF_FIXED)
    story = _tf_uints(P, "story", n)
    part = _tf_uints(P, "part", n)
    lst = _tf_column(P.get("list"), n, "uints", True)
    title = _tf_column(P.get("title"), n, "texts", True)
    text = _tf_column(P.get("text"), n, "texts", True)
    sh = _tf_column(P.get("shared"), n, "uints", True)
    shared_tab = None
    if p.has("tf-shared"):
        shared_tab = _tf_head(p, "tf-shared", nres)

    def rank(pp, ll):
        return TF_PARTS.index(pp) * 10 + (0 if ll is None else 1 + TF_LISTS.index(ll))

    parts, before, before_story = [], -1, 0
    for i in range(n):
        if story[i] not in cov or part[i] >= len(codes):
            _bad()
        pc = codes[part[i]]
        if pc not in TF_PARTS:
            _bad()
        lc = None
        if lst[i] is not None:
            if lst[i] >= len(codes):
                _bad()
            lc = codes[lst[i]]
            if lc not in TF_LISTS:
                _bad()
        r = rank(pc, lc)
        if story[i] < before_story or (story[i] == before_story and r < before):
            _bad()
        before_story, before = story[i], r
        row = {"story": story[i], "part": pc}
        if lc is not None:
            row["list"] = lc
        if sh[i] is not None:
            if title[i] is not None or text[i] is not None:
                _bad()
            if shared_tab is not None and sh[i] >= shared_tab[2]:
                _bad()
        if title[i] is not None:
            row["title"] = title[i]
        if text[i] is not None:
            row["text"] = text[i]
        parts.append(row)
    shared = []
    if shared_tab is not None:
        S, sres, sn = shared_tab
        if sres != res_i:
            _bad()
        key = _tf_column(S.get("key"), sn, "texts", False)
        stitle = _tf_column(S.get("title"), sn, "texts", False)
        stext = _tf_column(S.get("text"), sn, "texts", True)
        seen = set()
        for i in range(sn):
            if key[i] in seen:
                _bad()
            seen.add(key[i])
            row = {"key": key[i], "title": stitle[i]}
            if stext[i] is not None:
                row["text"] = stext[i]
            shared.append(row)
        for i, row in enumerate(parts):
            if sh[i] is not None:
                row["shared"] = shared[sh[i]]["key"]
    known = {s["n"] * 100 + f["n"] for s in stories for f in s["frames"]}
    frames = []
    if p.has("tf-frames"):
        F, fres, fn = _tf_head(p, "tf-frames", nres)
        if fres != res_i:
            _bad()
        fr = _tf_uints(F, "frame", fn)
        ftext = _tf_column(F.get("text"), fn, "texts", False)
        for i, f in enumerate(fr):
            if (i > 0 and f <= fr[i - 1]) or f // 100 not in cov:
                _bad()
            if f in known:
                _bad()                      # the frame is in "stories" already
            frames.append({"frame": f, "text": ftext[i]})
            known.add(f)
    questions = []
    if p.has("tf-questions"):
        Q, qres, qn = _tf_head(p, "tf-questions", nres)
        if qres != res_i:
            _bad()
        qc = _tf_codes(Q.get("codes"), TF_FIXED)
        qs, qp, ql, qk = (_tf_uints(Q, k, qn) for k in ("story", "part", "list", "k"))
        fr = _need(Q, "frames", lambda x: type(x) is dict)
        counts = _tf_uints(fr, "count", qn)
        ids = uvarints(_need(fr, "ids", is_bytes))
        if sum(counts) != len(ids):
            _bad()
        qq = _tf_column(Q.get("q"), qn, "texts", False)
        qa = _tf_column(Q.get("a"), qn, "texts", True)
        ref = _tf_ref_text(Q, qn)
        at, last_place, k = 0, None, 0
        for i in range(qn):
            if qs[i] not in cov or qp[i] >= len(qc) or ql[i] >= len(qc):
                _bad()
            pc, lc = qc[qp[i]], qc[ql[i]]
            if pc not in TF_PARTS or lc not in TF_LISTS:
                _bad()
            place = (qs[i], pc)
            if place != last_place:
                if last_place is not None and (qs[i] < last_place[0] or (
                        qs[i] == last_place[0] and TF_PARTS.index(pc) <= TF_PARTS.index(last_place[1]))):
                    _bad()
                last_place, k = place, 0
            k += 1
            if qk[i] != k:
                _bad()
            named = ids[at:at + counts[i]]
            at += counts[i]
            if any(f not in known for f in named):
                _bad()
            row = {"story": qs[i], "part": pc, "list": lc, "k": qk[i], "frames": named, "q": qq[i]}
            if qa[i] is not None:
                row["a"] = qa[i]
            if i in ref:
                row["refText"] = ref[i]
            questions.append(row)
    terms = []
    if p.has("tf-terms"):
        T, tres, tn = _tf_head(p, "tf-terms", nres)
        if tres != res_i:
            _bad()
        tfr, tk = _tf_uints(T, "frame", tn), _tf_uints(T, "k", tn)
        tterm = _tf_column(T.get("term"), tn, "texts", True)
        ttext = _tf_column(T.get("text"), tn, "texts", False)
        ref = _tf_ref_text(T, tn)
        k = 0
        for i in range(tn):
            if tfr[i] // 100 not in cov or (i > 0 and tfr[i] < tfr[i - 1]):
                _bad()
            k = k + 1 if i > 0 and tfr[i] == tfr[i - 1] else 1
            if tk[i] != k or tfr[i] not in known:
                _bad()
            row = {"frame": tfr[i], "k": k, "text": ttext[i]}
            if tterm[i] is not None:
                row["term"] = tterm[i]
            if i in ref:
                row["refText"] = ref[i]
            terms.append(row)
    framework = []
    if p.has("tf-framework"):
        W, wres, wn = _tf_head(p, "tf-framework", nres)
        if wres != res_i:
            _bad()
        wc = _tf_codes(W.get("codes"), TF_FRAMEWORK)
        code = _tf_uints(W, "code", wn)
        name = _tf_column(W.get("name"), wn, "texts", True)
        body = _tf_column(W["text"], wn, "texts", True) if "text" in W else None
        for i, c in enumerate(code):
            if c >= len(wc) or (i > 0 and c <= code[i - 1]):
                _bad()
            row = {"code": wc[c]}
            if name[i] is not None:
                row["name"] = name[i]
            if body is not None and body[i] is not None:
                row["text"] = body[i]
            framework.append(row)
    return {"res": p.res_key(res_i), "stories": coverage, "parts": parts, "questions": questions, "terms": terms,
            "shared": shared, "frames": frames, "framework": framework}


def _decode_obs(p: Segment) -> dict:
    _header_needs(p, "lang", "res", nonempty_res=True)
    for key in REQUIRED_TABLES["obs"]:
        if key not in p.h["tables"]:
            _bad()
    strings = _strtab(p.t["strings"])
    stories_in = p.t["stories"]
    if type(stories_in) is not list:
        _bad()
    stories, numbers = [], set()
    for s in stories_in:
        if type(s) is not dict:
            _bad()
        n = _need(s, "n", is_uint)
        if n < 1 or n > 50 or n in numbers:
            _bad()
        numbers.add(n)
        story = {"res": p.res_key(_need(s, "res", is_uint)), "n": n, "title": _need(s, "title", is_str)}
        if _opt(s, "reference", is_str) is not None:
            story["reference"] = s["reference"]
        if "refs" in s:
            refs = s["refs"]
            if type(refs) is not list or not all(type(r) is list and len(r) == 2 and is_uint(r[0]) and is_uint(r[1])
                                                  for r in refs):
                _bad()
            story["refs"] = [list(r) for r in refs]
        frames, fnums = [], set()
        for f in _need(s, "frames", lambda x: type(x) is list and len(x) > 0):
            if type(f) is not dict:
                _bad()
            fn = _need(f, "n", is_uint)
            if fn > 99 or fn in fnums:
                _bad()
            fnums.add(fn)
            frame = {"n": fn, "text": _need(f, "text", is_str)}
            if _opt(f, "image", is_str) is not None:
                frame["image"] = f["image"]
            frames.append(frame)
        story["frames"] = frames
        stories.append(story)
    out = {"stories": stories}
    for name in ("notes", "questions", "links", "study-notes", "study-questions"):
        if p.has(name):
            out[name] = _decode_obs_helps(p, name, strings)
    tf = _decode_obs_tf(p, stories)
    if tf is not None:
        out["tf"] = tf
    return out


# ---------------------------------------------------------------------------------------------------------------
# obsimg
# ---------------------------------------------------------------------------------------------------------------


def _decode_obsimg(p: Segment) -> dict:
    _header_needs(p, "lang", "group")
    for key in REQUIRED_TABLES["obsimg"]:
        if key not in p.h["tables"]:
            _bad()
    group = p.h["group"]
    if not (len(group) == 2 and group.isascii() and group.isdigit()) or not 1 <= int(group) <= 50:
        _bad()
    frames_in, meta_in = p.t["frames"], p.t["meta"]
    if type(frames_in) is not list or len(frames_in) == 0 or type(meta_in) is not list or len(meta_in) != 1:
        _bad()
    frames, last = [], -1
    for f in frames_in:
        if type(f) is not dict:
            _bad()
        n = _need(f, "n", lambda x: is_uint(x) and x > 0)
        if n <= last:
            _bad()
        last = n
        data = _need(f, "data", lambda x: type(x) is bytes and len(x) > 0)
        frames.append({"n": n, "media": _need(f, "media", is_str), "w": _need(f, "w", lambda x: is_uint(x) and x > 0),
                       "h": _need(f, "h", lambda x: is_uint(x) and x > 0), "data": data.hex()})
    row = meta_in[0]
    if type(row) is not dict:
        _bad()
    meta = {key: _need(row, key, is_str) for key in ("license", "credit", "changes", "source")}
    return {"frames": frames, "meta": meta}


# ---------------------------------------------------------------------------------------------------------------
# catalog
# ---------------------------------------------------------------------------------------------------------------


def _hex32(x):
    if not is_bytes(x, 32):
        _bad()
    return x.hex()


def _decode_catalog(p: Segment) -> dict:
    if p.cls != "catalog":
        _bad()
    if p.h["v"] != 1:
        _bad()
    for key in REQUIRED_TABLES["catalog"]:
        if key not in p.h["tables"]:
            _bad()
    t = p.t
    a = t["about"]
    if type(a) is not dict:
        _bad()
    if _need(a, "format", is_str) != "3.0":
        _bad()
    about = {"format": "3.0", "catalog": _need(a, "catalog", is_str), "publisher": _need(a, "publisher", is_str),
             "origin": _need(a, "origin", lambda x: x in ("published", "local") and type(x) is str),
             "revision": _need(a, "revision", is_uint), "built": _need(a, "built", is_str),
             "builder": _need(a, "builder", is_str)}
    if "previous" in a:
        about["previous"] = _hex32(a["previous"])
    if _opt(a, "name", is_str) is not None:
        about["name"] = a["name"]
    if _opt(a, "direction", lambda x: type(x) is str and x in ("ltr", "rtl")) is not None:
        about["direction"] = a["direction"]
    if "lang" in p.h and p.h["lang"] != about["catalog"]:
        _bad()

    resources, keys = [], set()
    if type(t["resources"]) is not list:
        _bad()
    for r in t["resources"]:
        if type(r) is not dict:
            _bad()
        res = {k: _need(r, k, is_str) for k in ("key", "title", "subject", "release", "license")}
        if res["key"] in keys:
            _bad()
        keys.add(res["key"])
        books = _need(r, "books", lambda x: is_bytes(x, 9))
        res["books"] = books.hex()
        for k in ("rights", "attribution"):
            if _opt(r, k, is_str) is not None:
                res[k] = r[k]
        if _opt(r, "source", is_str) is not None:
            res["source"] = r["source"]
        if _opt(r, "review", lambda x: type(x) is str and x in ("none", "community", "professional", "mixed")) is not None:
            res["review"] = r["review"]
        if _opt(r, "audience", lambda x: type(x) is str and x in ("translators", "readers")) is not None:
            res["audience"] = r["audience"]
        if _opt(r, "style", lambda x: type(x) is str and x in ("literal", "simple", "dynamic")) is not None:
            res["style"] = r["style"]
        resources.append(res)

    segments, ids = [], set()
    if type(t["segments"]) is not list:
        _bad()
    for s in t["segments"]:
        if type(s) is not dict:
            _bad()
        seg = {"id": _hex32(s.get("id")), "class": _need(s, "class", lambda x: type(x) is str and x in CLASSES),
               "size": _need(s, "size", is_uint), "ulen": _need(s, "ulen", is_uint), "inputs": _hex32(s.get("inputs"))}
        if seg["id"] in ids:
            _bad()
        ids.add(seg["id"])
        if _opt(s, "book", lambda x: type(x) is str and _BOOK_CODE.fullmatch(x) is not None) is not None:
            seg["book"] = s["book"]
        if _opt(s, "part", lambda x: type(x) is str and (x == "core" or _BOOK_CODE.fullmatch(x) is not None)) \
                is not None:
            seg["part"] = s["part"]
        if _opt(s, "group", is_str) is not None:
            seg["group"] = s["group"]
        segments.append(seg)

    units, unit_ids = [], set()
    if type(t["units"]) is not list:
        _bad()
    for u in t["units"]:
        if type(u) is not dict:
            _bad()
        uid = _need(u, "id", is_str)
        if uid in unit_ids:
            _bad()
        unit_ids.add(uid)
        idx = _need(u, "segments", lambda x: type(x) is list and len(x) > 0 and all(is_uint(i) for i in x))
        if any(i >= len(segments) for i in idx):
            _bad()
        unit = {"id": uid, "segments": list(idx)}
        if _opt(u, "needs", is_strlist) is not None:
            unit["needs"] = u["needs"]
        # "optional" is true or absent; an "aligned:" unit has it and no other unit does (catalog.md, cddl/catalog.cddl)
        if "optional" in u and u["optional"] is not True:
            _bad()
        if ("optional" in u) != uid.startswith("aligned:"):
            _bad()
        if uid.startswith("aligned:") and uid != "aligned:other":
            rng = aligned_range(uid[len("aligned:"):])
            if rng is None or not rng[0] <= rng[1]:
                _bad()                          # the part of an aligned unit is a group
        if "optional" in u:
            unit["optional"] = True
        units.append(unit)

    out = {"about": about, "resources": resources, "segments": segments, "units": units}
    if p.has("requires"):
        req = []
        if type(t["requires"]) is not list:
            _bad()
        for r in t["requires"]:
            if type(r) is not list or len(r) != 3 or not is_str(r[0]) or not is_uint(r[1]):
                _bad()
            req.append([r[0], r[1], _hex32(r[2])])
        out["requires"] = req
    if p.has("complements"):
        comps = []
        if type(t["complements"]) is not list:
            _bad()
        for c in t["complements"]:
            if type(c) is not dict:
                _bad()
            comp = {"kind": _need(c, "kind", is_str), "id": _hex32(c.get("id")), "size": _need(c, "size", is_uint),
                    "media": _need(c, "media", is_str), "version": _need(c, "version", is_str)}
            for k in ("lang", "for", "license"):
                if _opt(c, k, is_str) is not None:
                    comp[k] = c[k]
            comps.append(comp)
        out["complements"] = comps
    return out


# ---------------------------------------------------------------------------------------------------------------
# map and xmap (cddl/map.cddl, cddl/xmap.cddl, cddl/common.cddl "Counts of the maps", counts.md)
# ---------------------------------------------------------------------------------------------------------------

COUNT_UNITS = {("xmap", "strong"): "occurrences", ("xmap", "links"): "links", ("xmap", "notes"): "notes",
               ("map", "usage"): "notes", ("xtopics", "occurrences"): "verses"}
CONCEPT_KINDS = ("none", "person", "place", "event", "topic", "story")
TW_CATEGORIES = ("none", "kt", "names", "other")
BOOK_SOURCES = ("text", "list", "none")
# Tables of the core that must not be in a part (the shared names, strong/links/notes/usage, are told apart by shape)
CORE_ONLY = {"map": {"books", "names", "subtitles", "coverage", "obs"},
             "xmap": {"coverage", "concepts", "relations", "aliases", "strongs"},
             "xtopics": {"coverage", "topics", "relations", "strongs", "ranges", "chunks", "obs-frames", "gender", "geo", "routes"},
             "topics": {"coverage", "local", "people", "places"}}


def _map_header(p: Segment) -> tuple[bool, int | None]:
    """Checks the header of a map or xmap. Returns (is a core, book number of a part)."""
    has_lang = p.cls in ("map", "topics")
    h = p.h
    _header_needs(p, "part", "res", *(("lang",) if has_lang else ()))
    part = h["part"]
    if part != "core" and not _BOOK_CODE.fullmatch(part):
        _bad()
    if part == "core":
        if "book" in h:
            _bad()
        if p.cls in ("xmap", "xtopics") and len(h["res"]) == 0:
            _bad()
        number = None
    else:
        if part not in BOOK_NUMBER:
            _bad()                          # a verse id needs the book number
        if "book" in h and h["book"] != part:
            _bad()
        if h["res"] != []:
            _bad()
        number = BOOK_NUMBER[part]
    for key in required_tables(p.cls, h):
        if key not in h["tables"]:
            _bad()
    if part != "core":
        for key in CORE_ONLY[p.cls]:
            if p.has(key):
                _bad()                      # a core table in a part
    return part == "core", number


def _sorted_strtab(x) -> list[str]:
    """A string table of keys: strictly increasing by code point (so not repeated)."""
    keys = _strtab(x)
    if any(a >= b for a, b in zip(keys, keys[1:])):
        _bad()
    return keys


def _counts_table(p: Segment, name: str):
    tab = p.t[name]
    if type(tab) is not dict:
        _bad()
    unit = _need(tab, "unit", is_str)
    if unit != COUNT_UNITS[(p.cls, name)]:
        _bad()
    keys = _sorted_strtab(tab.get("keys"))
    nums = uvarints(_need(tab, "counts", is_bytes))
    at, rows = 0, {}
    for key in keys:
        if at >= len(nums):
            _bad()
        b = nums[at]
        at += 1
        if b == 0 or 3 * b > len(nums) - at:
            _bad()
        book, books = 0, {}
        for _ in range(b):
            delta, count, verses = nums[at:at + 3]
            at += 3
            if delta == 0:
                _bad()                      # books must strictly increase (the first delta is from 0)
            book += delta
            if book > 66 or count == 0:
                _bad()
            books[BOOKS[book - 1]] = [count, verses]
        rows[key] = books
    if at != len(nums):
        _bad()
    return {"unit": unit, "rows": rows}


def _verse_lists(tab, number: int) -> dict:
    if type(tab) is not dict:
        _bad()
    keys = _sorted_strtab(tab.get("keys"))
    nums = uvarints(_need(tab, "verses", is_bytes))
    at, out = 0, {}
    for key in keys:
        if at >= len(nums):
            _bad()
        n = nums[at]
        at += 1
        if n == 0 or n > len(nums) - at:
            _bad()
        offset, ids = 0, []
        for j in range(n):
            v = nums[at + j]
            if j > 0 and v == 0:
                _bad()                      # not strictly increasing
            offset += v
            if offset >= 1000000:
                _bad()
            ids.append(number * 1000000 + offset)
        at += n
        out[key] = ids
    if at != len(nums):
        _bad()
    return out


def _book_set(x) -> list[str]:
    if not is_bytes(x, 9):
        _bad()
    out = []
    for i in range(72):
        if (x[i >> 3] >> (i & 7)) & 1:
            if i >= 66:
                _bad()                      # a bit for a book that does not exist
            out.append(BOOKS[i])
    return out


def _coverage(c) -> dict:
    if type(c) is not dict:
        _bad()
    out = {}
    for source, entry in c.items():
        if type(entry) is not list or len(entry) not in (1, 2):
            _bad()
        o = {"whole": _book_set(entry[0])}
        if len(entry) == 2:
            partial = _book_set(entry[1])
            if set(partial) & set(o["whole"]):
                _bad()                      # a book both whole and partial
            if partial:
                o["partial"] = partial
        out[source] = o
    return out


def _str_map(m, value_test) -> dict:
    if type(m) is not dict or not all(value_test(v) for v in m.values()):
        _bad()
    return m


def _decode_xmap_core(p: Segment) -> dict:
    out = {"coverage": _coverage(p.t["coverage"]), "strong": _counts_table(p, "strong")}
    c = p.t["concepts"]
    if type(c) is not dict:
        _bad()
    ids = _sorted_strtab(c.get("ids"))
    cols = {k: uvarints(_need(c, k, is_bytes)) for k in ("kind", "tw", "source")}
    if any(len(v) != len(ids) for v in cols.values()):
        _bad()
    if any(x > 5 for x in cols["kind"]) or any(x > 3 for x in cols["tw"]):
        _bad()
    concepts = {}
    for i, cid in enumerate(ids):
        concepts[cid] = {"kind": CONCEPT_KINDS[cols["kind"][i]], "tw": TW_CATEGORIES[cols["tw"][i]],
                         "source": p.res_key(cols["source"][i])}
    out["concepts"] = concepts
    for name in ("links", "notes"):
        if p.has(name):
            out[name] = _counts_table(p, name)
    if p.has("relations"):
        r = p.t["relations"]
        if type(r) is not dict:
            _bad()
        types = _strtab(r.get("types"))
        rc = {k: uvarints(_need(r, k, is_bytes)) for k in ("from", "to", "type", "source", "confidence")}
        n = len(rc["from"])
        if any(len(v) != n for v in rc.values()):
            _bad()
        rels = []
        for i in range(n):
            if (rc["from"][i] >= len(ids) or rc["to"][i] >= len(ids) or rc["type"][i] >= len(types)
                    or rc["confidence"][i] > 100):
                _bad()
            rels.append({"from": ids[rc["from"][i]], "to": ids[rc["to"][i]], "type": types[rc["type"][i]],
                         "source": p.res_key(rc["source"][i]), "confidence": rc["confidence"][i]})
        out["relations"] = rels
    if p.has("aliases"):
        a = _str_map(p.t["aliases"], is_str)
        if any(v not in concepts for v in a.values()):
            _bad()
        out["aliases"] = a
    if p.has("strongs"):
        s = _str_map(p.t["strongs"], lambda v: type(v) is list and len(v) > 0 and all(type(x) is str for x in v)
                     and all(a < b for a, b in zip(v, v[1:])))
        if any(k not in concepts for k in s):
            _bad()
        out["strongs"] = s
    return out


def _decode_xmap(p: Segment) -> dict:
    core, number = _map_header(p)
    if core:
        return _decode_xmap_core(p)
    out = {"strong": _verse_lists(p.t["strong"], number)}
    for name in ("links", "notes"):
        if p.has(name):
            out[name] = _verse_lists(p.t[name], number)
    return out


def _decode_map(p: Segment) -> dict:
    core, number = _map_header(p)
    if not core:
        return {"usage": _verse_lists(p.t["usage"], number)} if p.has("usage") else {}
    books_in = p.t["books"]
    if type(books_in) is not list or len(books_in) != 66:
        _bad()
    books = []
    for b in books_in:
        if (type(b) is not list or len(b) != 4 or not all(type(x) is str for x in b)
                or b[3] not in BOOK_SOURCES):
            _bad()
        books.append(list(b))
    names = _str_map(p.t["names"], lambda v: type(v) is list and len(v) > 0 and all(type(x) is str for x in v))
    out = {"books": books, "names": names, "coverage": _coverage(p.t["coverage"])}
    if p.has("subtitles"):
        out["subtitles"] = _str_map(p.t["subtitles"], is_str)
    if p.has("usage"):
        out["usage"] = _counts_table(p, "usage")
    if p.has("obs"):
        o = p.t["obs"]
        if type(o) is not list or not all(type(x) is list and len(x) == 2 and is_uint(x[0]) and is_str(x[1])
                                          for x in o):
            _bad()
        out["obs"] = [list(x) for x in o]
    return out


TOPIC_KINDS = ("", "person", "place", "event", "topic", "story", "section")
TOPIC_NAME_SOURCES = ("alignment", "outline", "obs", "list")


def _verse_id_ok(v) -> bool:
    return is_uint(v) and 1 <= v // 1000000 <= 66


def _decode_xtopics_topics(p: Segment) -> tuple[list[str], dict]:
    t = p.t["topics"]
    if type(t) is not dict:
        _bad()
    ids = _sorted_strtab(t.get("ids"))
    n = len(ids)
    cols = {k: uvarints(_need(t, k, is_bytes)) for k in ("kind", "source", "ref")}
    refs = _strtab(t.get("refs"))
    title, ustrong = _strtab(t.get("title")), _strtab(t.get("ustrong"))
    if any(len(v) != n for v in cols.values()) or len(title) != n or len(ustrong) != n:
        _bad()
    if any(not 1 <= k <= 6 for k in cols["kind"]):
        _bad()
    nxt = 0                                 # refs: each text once, in the order of first use by the ids
    for r in cols["ref"]:
        if r == nxt:
            nxt += 1
        elif r > nxt:
            _bad()
    if nxt != len(refs):
        _bad()                              # a text no id uses
    if len(set(refs)) != len(refs):
        _bad()
    topics = {}
    for i, tid in enumerate(ids):
        topics[tid] = {"kind": TOPIC_KINDS[cols["kind"][i]], "source": p.res_key(cols["source"][i]),
                       "ref": refs[cols["ref"][i]], "title": title[i], "ustrong": ustrong[i]}
    return ids, topics


def _decode_xtopics_core(p: Segment) -> dict:
    out = {"coverage": _coverage(p.t["coverage"])}
    ids, topics = _decode_xtopics_topics(p)
    out["topics"] = topics
    occ = _counts_table(p, "occurrences")
    for key, books in occ["rows"].items():
        if key not in topics or any(count != verses for count, verses in books.values()):
            _bad()
    out["occurrences"] = occ
    if p.has("relations"):
        r = p.t["relations"]
        if type(r) is not dict:
            _bad()
        types = _strtab(r.get("types"))
        external = _sorted_strtab(r.get("external"))
        rc = {k: uvarints(_need(r, k, is_bytes)) for k in ("from", "to", "type", "source", "confidence")}
        n = len(rc["from"])
        if any(len(v) != n for v in rc.values()):
            _bad()
        ends = ids + external
        rels = []
        for i in range(n):
            if (rc["from"][i] >= len(ends) or rc["to"][i] >= len(ends) or rc["type"][i] >= len(types)
                    or rc["confidence"][i] > 100):
                _bad()
            rels.append({"from": ends[rc["from"][i]], "to": ends[rc["to"][i]], "type": types[rc["type"][i]],
                         "source": p.res_key(rc["source"][i]), "confidence": rc["confidence"][i]})
        out["relations"] = rels
    if p.has("strongs"):
        s = _str_map(p.t["strongs"], lambda v: type(v) is list and len(v) > 0 and all(type(x) is str for x in v)
                     and all(a < b for a, b in zip(v, v[1:])))
        if any(k not in topics for k in s):
            _bad()
        out["strongs"] = s
    if p.has("ranges"):
        g = _str_map(p.t["ranges"], lambda v: type(v) is list and len(v) > 0 and all(
            type(x) is list and len(x) == 2 and _verse_id_ok(x[0]) and _verse_id_ok(x[1]) and x[0] <= x[1]
            for x in v))
        if any(k not in topics for k in g):
            _bad()
        out["ranges"] = {k: [list(x) for x in v] for k, v in g.items()}
    if p.has("chunks"):
        c = _str_map(p.t["chunks"], lambda v: type(v) is list and len(v) > 0 and all(
            type(x) is list and len(x) == 2 and _verse_id_ok(x[0]) and _verse_id_ok(x[1]) and x[0] <= x[1]
            for x in v))
        for book, v in c.items():
            number = BOOK_NUMBER.get(book)
            if number is None:
                _bad()
            if any(x[0] // 1000000 != number or x[1] // 1000000 != number for x in v):
                _bad()
            if any(b[0] <= a[1] for a, b in zip(v, v[1:])):
                _bad()
        out["chunks"] = {k: [list(x) for x in v] for k, v in c.items()}
    if p.has("obs-frames"):
        f = _str_map(p.t["obs-frames"], lambda v: type(v) is list and len(v) > 0 and all(
            type(x) is list and len(x) == 2 and _verse_id_ok(x[0]) and _verse_id_ok(x[1]) and x[0] <= x[1]
            for x in v))
        if any(OBS_FRAME_KEY.fullmatch(k) is None for k in f):
            _bad()
        if any(x[0] // 1000 != x[1] // 1000 for v in f.values() for x in v):
            _bad()
        out["obs-frames"] = {k: [list(x) for x in v] for k, v in f.items()}
    if p.has("gender"):
        g = uvarints(_need(p.t, "gender", is_bytes))
        if len(g) != len(ids):
            _bad()                          # one number per row of topics.ids
        gender = {}
        for tid, v in zip(ids, g):
            if v == 0:
                continue
            if v > 2 or topics[tid]["kind"] != "person" or not tid.startswith("per:"):
                _bad()
            gender[tid] = v
        out["gender"] = gender
    if p.has("geo"):
        out["geo"] = _xtopics_geo(p.t["geo"], ids, topics)
    if p.has("routes"):
        out["routes"] = _xtopics_routes(p.t["routes"], ids, topics)
    return out


def _xtopics_geo(t, ids: list[str], topics: dict) -> dict:
    """The table geo (xtopics.cddl): lat, lon (deltas), sure, form (uvarints), one value per row of topics.ids. Returns the entry of each place."""
    if type(t) is not dict or any(k not in t for k in ("lat", "lon", "sure", "form")):
        _bad()
    sure, form = uvarints(t["sure"]), uvarints(t["form"])
    lat, lon = deltas(t["lat"], -MAX_INT), deltas(t["lon"], -MAX_INT)
    if any(len(c) != len(ids) for c in (sure, form, lat, lon)):
        _bad()
    out = {}
    for i, tid in enumerate(ids):
        if sure[i] > 3:
            _bad()
        if topics[tid]["kind"] != "place":
            if sure[i] or form[i] or lat[i] or lon[i]:
                _bad()                      # only a place has a value
            continue
        if not 1 <= form[i] <= 5:
            _bad()
        if sure[i] == 0:
            if lat[i] or lon[i]:
                _bad()                      # no point: 0, 0
        elif not (-9000 <= lat[i] <= 9000 and -18000 <= lon[i] <= 18000):
            _bad()
        out[tid] = {"lat": lat[i], "lon": lon[i], "sure": sure[i], "form": form[i]}
    return out


def _xtopics_routes(t, ids: list[str], topics: dict) -> list:
    """The table routes (xtopics.cddl): event, count, stops (uvarints); rows of topics.ids."""
    if type(t) is not dict or any(k not in t for k in ("event", "count", "stops")):
        _bad()
    event, count, stops = uvarints(t["event"]), uvarints(t["count"]), uvarints(t["stops"])
    if len(event) != len(count) or len(stops) != sum(count):
        _bad()
    out, at = [], 0
    for e, c in zip(event, count):
        if e >= len(ids) or topics[ids[e]]["kind"] != "event" or c < 2:
            _bad()
        run = stops[at:at + c]
        at += c
        if any(s >= len(ids) or topics[ids[s]]["kind"] != "place" for s in run) or any(a == b for a, b in zip(run, run[1:])):
            _bad()
        out.append({"event": ids[e], "stops": [ids[s] for s in run]})
    return out


# A frame key of the xtopics table obs-frames: story 1 to 50 and frame 1 to 99, no leading zeros ("1:3")
OBS_FRAME_KEY = re.compile(r"(?:[1-9]|[1-4][0-9]|50):[1-9][0-9]?")


def _decode_xtopics(p: Segment) -> dict:
    core, number = _map_header(p)
    if core:
        return _decode_xtopics_core(p)
    return {"occurrences": _verse_lists(p.t["occurrences"], number)}


def _topic_name(x) -> list:
    if (type(x) is not list or len(x) != 4 or not is_str(x[0]) or x[0] == "" or x[1] not in TOPIC_NAME_SOURCES
            or not is_uint(x[2]) or x[2] == 0):
        _bad()
    return [x[0], x[1], x[2], _book_set(x[3])]


def _local_topic(v) -> bool:
    return (type(v) is dict and type(v.get("names")) is list and len(v["names"]) > 0 and all(is_str(x) for x in v["names"])
            and ("refs" not in v or (type(v["refs"]) is list and all(
                type(r) is list and len(r) == 2 and _verse_id_ok(r[0]) and _verse_id_ok(r[1]) for r in v["refs"])))
            and ("related" not in v or is_strlist(v["related"])))


def _decode_topics(p: Segment) -> dict:
    core, number = _map_header(p)
    if not core:
        return {"names": _verse_lists(p.t["names"], number)} if p.has("names") else {}
    names_in = p.t["names"]
    if type(names_in) is not dict:
        _bad()
    names = {}
    for tid, rows in names_in.items():
        if type(rows) is not list or len(rows) == 0:
            _bad()
        names[tid] = [_topic_name(x) for x in rows]
    out = {"names": names}
    if p.has("local"):
        local = _str_map(p.t["local"], _local_topic)
        # Only the keys of local-topics: any other key of an entry is ignored, as the TypeScript reader does
        out["local"] = {k: {key: jsonable(v[key]) for key in ("names", "refs", "related") if key in v} for k, v in local.items()}
    out["coverage"] = _coverage(p.t["coverage"])
    if p.has("people"):
        out["people"] = _topics_people(p.t["people"], "per:")
    if p.has("places"):
        out["places"] = _topics_people(p.t["places"], "lug:")
    return out


def _topics_people(t, prefix: str) -> dict:
    """The table people (``per:``) or places (``lug:``) of a topics core (topics.cddl): names, notes, aliases; any other key is ignored."""
    if type(t) is not dict or any(k not in t for k in ("names", "notes", "aliases")):
        _bad()
    out = {}
    for key in ("names", "notes"):
        m = t[key]
        if type(m) is not dict or any(type(k) is not str or not k.startswith(prefix) for k in m):
            _bad()
        if any(not is_str(v) or v == "" for v in m.values()):
            _bad()
        out[key] = dict(m)
    a = t["aliases"]
    if type(a) is not dict:
        _bad()
    aliases = {}
    for k, v in a.items():
        if type(k) is not str or k == "" or type(v) is not list or len(v) == 0:
            _bad()
        if any(not is_str(x) or not x.startswith(prefix) for x in v) or any(x >= y for x, y in zip(v, v[1:])):
            _bad()                          # ids of the prefix, sorted by code point, no repeat
        aliases[k] = list(v)
    out["aliases"] = aliases
    return out


# ---------------------------------------------------------------------------------------------------------------
# aligned (cddl/aligned.cddl, tests/README.md "aligned")
# ---------------------------------------------------------------------------------------------------------------

_ALIGNED_GROUP = re.compile(r"([a-z][a-z ]{0,5})-([a-z](?:[a-z ]{0,4}[a-z])?)|([a-z](?:[a-z ]{0,4}[a-z])?)|other")


def aligned_range(group: str) -> tuple[str, str] | None:
    """(P, Q) of a group text (a lone prefix is P-P), or None for "other" and for a text that is no group."""
    m = _ALIGNED_GROUP.fullmatch(group)
    if not m or group == "other":
        return None
    if m.group(3) is not None:
        return m.group(3), m.group(3)
    return m.group(1), m.group(2)


def in_aligned_range(key: str, p: str, q: str) -> bool:
    """P <= key and key[:len(Q)] <= Q, both by code point (Python compares str by code point)."""
    return p <= key and key[:len(q)] <= q


def aligned_ranges_of_catalog(catalog_out: dict) -> list[tuple[str, str]]:
    """The ranges of the ``aligned:{part}`` units of a catalog's reader output (``other`` has none)."""
    out = []
    for u in catalog_out["units"]:
        if u["id"].startswith("aligned:"):
            r = aligned_range(u["id"][len("aligned:"):])
            if r is not None:
                out.append(r)
    return out


def _decode_aligned(p: Segment, ranges: list[tuple[str, str]] | None = None) -> dict:
    _header_needs(p, "lang", "group", "res", nonempty_res=True)
    group = p.h["group"]
    m = _ALIGNED_GROUP.fullmatch(group)
    if not m:
        _bad()
    rng = aligned_range(group)
    if rng is not None and not rng[0] <= rng[1]:
        _bad()                              # P after Q: "d-b"
    for name in ("keys", "strongs", "data"):
        if name not in p.h["tables"]:
            _bad()
    keys = texts_column(p.t["keys"])
    strongs = _strtab(p.t["strongs"])
    if len(set(strongs)) != len(strongs):
        _bad()                              # a text twice in strongs
    data = uvarints(p.t["data"])
    prev = None
    for k in keys:
        if k == "" or (prev is not None and k <= prev):
            _bad()                          # empty, repeated or not sorted
        prev = k
        if rng is not None and not in_aligned_range(k, *rng):
            _bad()
        if rng is None and ranges is not None and any(in_aligned_range(k, a, b) for a, b in ranges):
            _bad()                          # "other" holds no key of a range of the catalog
    entries = {}
    at, n = 0, len(data)

    def take() -> int:
        nonlocal at
        if at >= n:
            _bad()                          # cut short
        at += 1
        return data[at - 1]

    for k in keys:
        s = take()
        if s == 0:
            _bad()                          # an entry with no Strong key
        entry, used = {}, set()
        for _ in range(s):
            idx = take()
            if idx >= len(strongs) or idx in used:
                _bad()
            used.add(idx)
            books, book = {}, 0
            nb = take()
            if nb == 0:
                _bad()                      # a Strong key with no book
            for _ in range(nb):
                delta = take()
                book += delta
                verses, occ = take(), take()
                if delta == 0 or book > 66 or verses == 0 or verses > occ:
                    _bad()
                books[BOOKS[book - 1]] = [verses, occ]
            entry[strongs[idx]] = books
        entries[k] = entry
    if at != n:
        _bad()                              # numbers left over
    return {"entries": entries}


_DECODERS = {"aligned": _decode_aligned, "xtopics": _decode_xtopics, "topics": _decode_topics, "book": _decode_book, "orig": _decode_orig, "art": _decode_art, "lex": _decode_lex,
             "obs": _decode_obs, "obsimg": _decode_obsimg, "catalog": _decode_catalog, "map": _decode_map, "xmap": _decode_xmap}


def decode_segment(p: Segment, as_class: str | None = None, aligned_ranges: list | None = None) -> dict:
    """Step 5: the tables of the class. Returns the reader output of a segment file.

    ``as_class`` forces the schema (a catalog of a transfer file is read against the tables of a catalog, whatever
    its own header says).
    """
    cls = as_class or p.cls
    out = _decode_aligned(p, aligned_ranges) if cls == "aligned" else _DECODERS[cls](p)
    out["id"] = p.id
    out["h"] = jsonable(p.h)
    return out


def read_segment(data: bytes, expect_id: bytes | None = None, aligned_ranges: list | None = None,
                 trusted: dict | None = None) -> dict:
    """``aligned_ranges``: the (P, Q) ranges of the catalog's aligned units; with them an ``other`` part is checked.

    ``trusted``: ``None`` (no keys: ``sig`` is ignored) or a map from key id to the 64 hex digits of a raw public key.
    """
    p = parse_segment(data, expect_id)
    out = decode_segment(p, aligned_ranges=aligned_ranges)
    if trusted is not None and p.cls == "catalog":
        _check_signature(p, out, trusted)
    return out


# ---------------------------------------------------------------------------------------------------------------
# Signatures (catalog.md, "Signatures")
# ---------------------------------------------------------------------------------------------------------------


def _trusted_keys(trusted: dict) -> dict[str, bytes]:
    """key id -> raw key, only for the keys whose id, computed from the bytes, is the one they are listed under."""
    keys = {}
    for kid, hexkey in trusted.items():
        if type(kid) is not str or type(hexkey) is not str or len(hexkey) != 64:
            continue
        try:
            raw = bytes.fromhex(hexkey)
        except ValueError:
            continue
        if hashlib.sha256(raw).hexdigest()[:16] == kid:
            keys[kid] = raw
    return keys


def _check_signature(p: Segment, out: dict, trusted: dict, in_transfer: bool = False) -> None:
    """Rule 2 to 5 of catalog.md: adds ``sig`` to ``out`` or raises E_SIGNATURE. A local catalog is left alone, except
    inside a transfer file, where it is rejected (transfer.md, "Receiving", step 2)."""
    if out["about"]["origin"] != "published":
        if in_transfer:
            _fail("E_SIGNATURE")
        return
    sig = p.file_header.get("sig")
    if type(sig) is not list or not sig:
        _fail("E_SIGNATURE")
    elements = []
    for el in sig:
        if (type(el) is not dict or not is_str(el.get("key")) or el.get("alg") != "ed25519"
                or type(el.get("alg")) is not str or not is_bytes(el.get("s"), 64)):
            _fail("E_SIGNATURE")
        elements.append(el)
    keys = _trusted_keys(trusted)
    id_ = bytes.fromhex(p.id)
    first = None
    for el in elements:
        raw = keys.get(el["key"])
        if raw is None:
            continue
        if not ed25519.verify(raw, id_, bytes(el["s"])):
            _fail("E_SIGNATURE")
        if first is None:
            first = el["key"]
    if first is None:
        _fail("E_SIGNATURE")
    out["sig"] = {"key": first, "valid": True}


# ---------------------------------------------------------------------------------------------------------------
# The transfer file (transfer.md)
# ---------------------------------------------------------------------------------------------------------------


def _read_transfer(data: bytes, trusted: dict | None = None) -> dict:
    _check_fixed(data, (2,))
    ilen = int.from_bytes(data[8:12], "big")
    if len(data) < 12 + ilen:
        _fail("E_TRUNCATED")
    try:
        index = _cbor_one(data[12:12 + ilen])
    except _TooDeep:
        _fail("E_LIMIT")
    except _Malformed:
        _fail("E_HEADER")
    if type(index) is not dict:
        _fail("E_HEADER")

    def hdr(ok: bool):
        if not ok:
            _fail("E_HEADER")

    hdr(_ints_in_range(index))
    hdr(index.get("mode") in ("full", "update") and type(index.get("mode")) is str)
    catalogs, entries = index.get("catalogs"), index.get("entries")
    hdr(type(catalogs) is list and len(catalogs) > 0 and all(is_bytes(c, 32) for c in catalogs)
        and len(set(catalogs)) == len(catalogs))
    hdr(type(entries) is list and len(entries) > 0 and all(type(e) is dict for e in entries))
    seen, total = set(), 0
    for e in entries:
        hdr(is_bytes(e.get("id"), 32) and e["id"] not in seen)
        seen.add(e["id"])
        hdr(type(e.get("kind")) is str and e["kind"] in ("segment", "complement"))
        hdr(is_uint(e.get("offset")) and is_uint(e.get("size")))
        hdr(e["offset"] == total)
        total += e["size"]
        hdr(total <= MAX_INT)
        if "class" in e:
            hdr(e["kind"] == "segment" and type(e["class"]) is str and e["class"] in CLASSES)
    position = {e["id"]: i for i, e in enumerate(entries)}
    for c in catalogs:
        i = position.get(c)
        hdr(i is not None and i < len(catalogs) and entries[i]["kind"] == "segment"
            and entries[i].get("class") == "catalog")
    if "base" in index:
        b = index["base"]
        hdr(type(b) is list and all(type(x) is list and len(x) == 2 and is_str(x[0]) and is_uint(x[1]) for x in b))
    for key in ("made", "by"):
        if key in index:
            hdr(is_str(index[key]))

    # step 4
    available = len(data) - 12 - ilen
    last_catalog = entries[len(catalogs) - 1]
    if available < last_catalog["offset"] + last_catalog["size"]:
        _fail("E_TRUNCATED")
    if available > total:
        _fail("E_TRAILING")

    # step 5
    base = 12 + ilen

    def entry_bytes(e):
        return data[base + e["offset"]:base + e["offset"] + e["size"]]

    parsed = {}
    for e in entries[:len(catalogs)]:
        parsed[e["id"]] = parse_segment(entry_bytes(e), e["id"], must_class="catalog")
    statuses = []
    for i, e in enumerate(entries):
        if e["offset"] + e["size"] > available:
            status = "missing"
        elif e["id"] in parsed:
            status = "ok"
        elif e["kind"] == "complement":
            status = "ok" if hashlib.sha256(entry_bytes(e)).digest() == e["id"] else "E_ID"
        else:
            try:
                parse_segment(entry_bytes(e), e["id"])
                status = "ok"
            except LP3Error as err:
                status = err.code
        statuses.append(status)
    # step 6
    catalog_outputs = [decode_segment(parsed[c], "catalog") for c in catalogs]
    if trusted is not None:
        for c, o in zip(catalogs, catalog_outputs):
            _check_signature(parsed[c], o, trusted, True)

    index_out = {k: jsonable(v) for k, v in index.items() if k not in ("mode", "catalogs", "entries", "base",
                                                                         "made", "by")}
    index_out["mode"] = index["mode"]
    index_out["catalogs"] = [c.hex() for c in catalogs]
    index_out["entries"] = []
    for e in entries:
        entry = {"id": e["id"].hex(), "kind": e["kind"], "offset": e["offset"], "size": e["size"]}
        if "class" in e:
            entry["class"] = e["class"]
        index_out["entries"].append(entry)
    for key in ("base", "made", "by"):
        if key in index:
            index_out[key] = index[key]
    entries_out = []
    for e, status in zip(entries, statuses):
        o = {"id": e["id"].hex(), "kind": e["kind"], "status": status}
        if "class" in e:
            o["class"] = e["class"]
        entries_out.append(o)
    return {"index": index_out, "entries": entries_out, "catalogs": catalog_outputs}


# ---------------------------------------------------------------------------------------------------------------
# Entry points
# ---------------------------------------------------------------------------------------------------------------


def read_file(data: bytes, expect: str | None = None, trusted: dict | None = None) -> dict:
    """The reader output of a file: the object of tests/README.md, or ``{"error": code}``.

    ``expect`` is ``None`` (the kind byte says how to read the file), ``"segment"`` or ``"transfer"`` (any other
    kind is E_KIND).
    """
    try:
        if expect == "segment":
            return read_segment(data, trusted=trusted)
        if expect == "transfer":
            return _read_transfer(data, trusted)
        kind = _check_fixed(data, (1, 2))
        return read_segment(data, trusted=trusted) if kind == 1 else _read_transfer(data, trusted)
    except LP3Error as e:
        return {"error": e.code}


BASEMAP_MAX = 4194304                       # the most a basemap inflates to (catalog.md)


def read_basemap(data: bytes) -> dict:
    """The reader output of a ``basemap`` complement file (catalog.md, "The basemap complement"): ``{"bbox", "paths"}`` or ``{"error": code}``.

    The id the catalog lists is the sha256 of the file bytes, checked by whoever downloads the file, as for any complement. A layer above 3 is skipped,
    not drawn, not an error."""
    try:
        inflater = zlib.decompressobj(-15)
        try:
            body = inflater.decompress(data, BASEMAP_MAX + 1)
        except zlib.error:
            _fail("E_INFLATE")
        if len(body) > BASEMAP_MAX or not inflater.eof or inflater.unused_data or inflater.unconsumed_tail:
            _fail("E_INFLATE")
        try:
            doc = _cbor_one(body)
        except _TooDeep:
            _fail("E_LIMIT")
        except _Malformed:
            _bad()
        if type(doc) is not dict or any(k not in doc for k in ("bbox", "layer", "count", "x", "y")):
            _bad()
        if not _ints_in_range(doc):
            _bad()
        bbox = doc["bbox"]
        if type(bbox) is not list or len(bbox) != 4 or any(type(n) is not int for n in bbox):
            _bad()
        w, s, e, n = bbox
        if w > e or s > n or w < -18000 or e > 18000 or s < -9000 or n > 9000:
            _bad()
        layer, count = uvarints(doc["layer"]), uvarints(doc["count"])
        x, y = deltas(doc["x"], -MAX_INT), deltas(doc["y"], -MAX_INT)
        if len(layer) != len(count):
            _bad()
        if any(l < 1 or (l <= 3 and c < (2 if l == 3 else 3)) for l, c in zip(layer, count)):
            _bad()
        if len(x) != sum(count) or len(y) != len(x):
            _bad()
        if any(not (w <= a <= e and s <= b <= n) for a, b in zip(x, y)):
            _bad()
        paths, at = [], 0
        for l, c in zip(layer, count):
            if l <= 3:
                paths.append({"layer": l, "points": [[x[at + k], y[at + k]] for k in range(c)]})
            at += c
        return {"bbox": bbox, "paths": paths}
    except LP3Error as e:
        return {"error": e.code}


ROADS_MAX = 8388608                         # the most a roads complement inflates to (catalog.md)


def read_roads(data: bytes) -> dict:
    """The reader output of a ``roads`` complement file (catalog.md, "The roads complement"): ``{"bbox", "nodes", "edges"}`` or ``{"error": code}``.

    Each edge is ``{"a", "b", "km10", "sure", "points"}`` (the length in tenths of km, as on the wire: the canonical text has integers only); ``points`` is the
    trace from node ``a`` to node ``b``, both nodes included."""
    try:
        inflater = zlib.decompressobj(-15)
        try:
            body = inflater.decompress(data, ROADS_MAX + 1)
        except zlib.error:
            _fail("E_INFLATE")
        if len(body) > ROADS_MAX or not inflater.eof or inflater.unused_data or inflater.unconsumed_tail:
            _fail("E_INFLATE")
        try:
            doc = _cbor_one(body)
        except _TooDeep:
            _fail("E_LIMIT")
        except _Malformed:
            _bad()
        keys = ("bbox", "nx", "ny", "ea", "eb", "km10", "sure", "count", "x", "y")
        if type(doc) is not dict or any(k not in doc for k in keys):
            _bad()
        if not _ints_in_range(doc):
            _bad()
        bbox = doc["bbox"]
        if type(bbox) is not list or len(bbox) != 4 or any(type(n) is not int for n in bbox):
            _bad()
        w, s, e, n = bbox
        if w > e or s > n or w < -18000 or e > 18000 or s < -9000 or n > 9000:
            _bad()
        nx, ny = deltas(doc["nx"], -MAX_INT), deltas(doc["ny"], -MAX_INT)
        ea, eb, km10, sure, count = (uvarints(doc[k]) for k in ("ea", "eb", "km10", "sure", "count"))
        x, y = deltas(doc["x"], -MAX_INT), deltas(doc["y"], -MAX_INT)
        if len(nx) != len(ny):
            _bad()
        if any(not (w <= a <= e and s <= b <= n) for a, b in zip(nx, ny)):
            _bad()
        if not (len(ea) == len(eb) == len(km10) == len(sure) == len(count)):
            _bad()
        nodes = [[a, b] for a, b in zip(nx, ny)]
        if any(a >= len(nodes) or b >= len(nodes) or a == b for a, b in zip(ea, eb)):
            _bad()
        if any(v < 1 or v > 3 for v in sure) or any(k < 1 for k in km10):
            _bad()
        if len(x) != sum(count) or len(y) != len(x):
            _bad()
        if any(not (w <= a <= e and s <= b <= n) for a, b in zip(x, y)):
            _bad()
        edges, at = [], 0
        for i in range(len(ea)):
            inner = [[x[at + k], y[at + k]] for k in range(count[i])]
            at += count[i]
            edges.append({"a": ea[i], "b": eb[i], "km10": km10[i], "sure": sure[i],
                          "points": [nodes[ea[i]]] + inner + [nodes[eb[i]]]})
        return {"bbox": bbox, "nodes": nodes, "edges": edges}
    except LP3Error as e:
        return {"error": e.code}


def compact_text(obj) -> str:
    """The canonical text of tests/README.md: no whitespace, keys sorted by code point, UTF-8 not escaped."""
    return json.dumps(obj, sort_keys=True, separators=(",", ":"), ensure_ascii=False)


def canonical_text(obj) -> str:
    """The canonical text indented by two spaces, as the ``*.expected.json`` files hold it (with a final newline).

    A rejected file is the one-line ``{"error": "<code>"}`` those files hold.
    """
    if isinstance(obj, dict) and list(obj) == ["error"]:
        return json.dumps(obj, ensure_ascii=False) + "\n"
    return json.dumps(obj, sort_keys=True, indent=2, ensure_ascii=False) + "\n"


USAGE = "usage: python lp3read.py <file> [--keys <keys.json>] [--trusted <hex key>]...\n"


def _args(argv: list[str]):
    """(file, trusted) or None. ``--keys`` a JSON file {key id: 64 hex}; ``--trusted`` one raw key, its id computed."""
    file, trusted, i = None, None, 1
    while i < len(argv):
        a = argv[i]
        if a in ("--keys", "--trusted"):
            if i + 1 >= len(argv):
                return None
            v = argv[i + 1]
            i += 2
            trusted = {} if trusted is None else trusted
            if a == "--keys":
                with open(v, "rb") as f:
                    m = json.loads(f.read().decode("utf-8"))
                if type(m) is not dict:
                    return None
                trusted.update(m)
            else:
                try:
                    raw = bytes.fromhex(v)
                except ValueError:
                    raw = b""
                trusted[hashlib.sha256(raw).hexdigest()[:16]] = v.lower()
        elif file is None and not a.startswith("--"):
            file, i = a, i + 1
        else:
            return None
    return None if file is None else (file, trusted)


def main(argv: list[str]) -> int:
    try:
        parsed = _args(argv)
    except (OSError, ValueError) as e:
        sys.stderr.write(f"lp3read: {e}\n")
        return 2
    if parsed is None:
        sys.stderr.write(USAGE)
        return 2
    path, trusted = parsed
    try:
        with open(path, "rb") as f:
            data = f.read()
    except OSError as e:
        sys.stderr.write(f"lp3read: {e}\n")
        return 2
    try:
        if path.endswith(".roads"):
            out = read_roads(data)
        else:
            out = read_basemap(data) if path.endswith(".basemap") else read_file(data, trusted=trusted)
        text = canonical_text(out)
    except Exception as e:  # a bug of this reader, never a verdict on the file: exit 3, not 1
        sys.stderr.write(f"lp3read: internal error ({type(e).__name__}: {e}); this is a bug of the reader, "
                         "not a rejection of the file\n")
        return 3
    sys.stdout.buffer.write(text.encode("utf-8"))
    return 1 if "error" in out and list(out) == ["error"] else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
