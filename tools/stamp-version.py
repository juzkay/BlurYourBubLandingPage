#!/usr/bin/env python3
"""
Cache-busting for a site with no build step.

The problem this solves: every script here is a plain ES module fetched by URL, and a browser
that has already cached `js/ui/app.js` has no way to learn a new one exists. A deploy would
land, the CDN would serve the new HTML, and returning visitors would keep running last week's
JavaScript — with no error and no visible symptom. That failure mode ate real debugging time
during development ("still broken" reports that were stale caches), and it is considerably worse
once strangers are the ones stuck on it.

The fix is to make the URL change whenever the code does. Every first-party `.js` and `.css`
reference gets a `?v=<hash>` where the hash is derived from the contents of all first-party
source. Same code in, same hash out; one byte changed anywhere, every URL moves at once.

Stamping every file with one shared hash — rather than each file with its own — is deliberate.
A module graph must not be allowed to load two copies of the same module under two URLs, which
is exactly what per-file hashes cause the moment one file changes and its importer does not.

`vendor/` is left alone on purpose: those files are third-party drops that change only when
deliberately replaced, and onnxruntime builds URLs to its own `.wasm` files at runtime from a
directory path a query string would corrupt.

Usage:
    python3 tools/stamp-version.py            # stamp in place
    python3 tools/stamp-version.py --check    # report what would change, write nothing
    python3 tools/stamp-version.py --strip    # remove all stamps (back to clean source)

This runs in CI before the Pages upload, so committed source stays unstamped and readable.
"""

from __future__ import annotations

import hashlib
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent

# Files that are rewritten, and whose contents also feed the version hash.
TARGETS = [
    "app/index.html",
    "app/app.css",
    "app/core-shim.js",
    "account/index.html",
    "account/account.css",
    "account/config.js",
]
TARGET_DIRS = ["app/js", "account/js"]

# An existing stamp, so the script is idempotent and can be re-run or reverted.
STAMP = re.compile(r"\?v=[0-9a-f]{8,}")


def is_first_party(spec: str) -> bool:
    """Local, relative, and not a third-party drop we must not touch."""
    if spec.startswith(("http://", "https://", "//", "data:", "blob:")):
        return False
    if "vendor/" in spec:
        return False
    return spec.split("?")[0].endswith((".js", ".mjs", ".css"))


def collect() -> list[Path]:
    files = [ROOT / t for t in TARGETS if (ROOT / t).is_file()]
    for d in TARGET_DIRS:
        files.extend(sorted((ROOT / d).rglob("*.js")))
    return files


def strip(text: str) -> str:
    return STAMP.sub("", text)


def version(files: list[Path]) -> str:
    """
    Hashed over stamp-free content, so the input to the hash never depends on the last hash —
    otherwise re-running the script would keep producing a new version from unchanged code.
    """
    h = hashlib.sha256()
    for f in sorted(files):
        h.update(f.relative_to(ROOT).as_posix().encode())
        h.update(strip(f.read_text(encoding="utf-8")).encode())
    return h.hexdigest()[:10]


def rewrite(text: str, ver: str | None) -> str:
    """`ver=None` strips instead of stamping."""

    def sub_spec(spec: str) -> str:
        if not is_first_party(spec):
            return spec
        bare = strip(spec)
        return bare if ver is None else f"{bare}?v={ver}"

    def js_line(line: str) -> str:
        # JSDoc `import('./x.js')` type references are comments, not loads. Rewriting them would
        # be harmless at runtime but would churn documentation on every deploy for no benefit.
        if line.lstrip().startswith(("*", "//", "/*")):
            return line
        line = re.sub(
            r"""((?:^|[\s;,({=])(?:from|import)\s*\(?\s*)(['"])([^'"]+)\2""",
            lambda m: f"{m.group(1)}{m.group(2)}{sub_spec(m.group(3))}{m.group(2)}",
            line,
        )
        return line

    return "\n".join(js_line(l) for l in text.split("\n"))


def rewrite_html(text: str, ver: str | None) -> str:
    def sub_attr(m: re.Match) -> str:
        attr, quote, spec = m.group(1), m.group(2), m.group(3)
        if not is_first_party(spec):
            return m.group(0)
        bare = strip(spec)
        out = bare if ver is None else f"{bare}?v={ver}"
        return f"{attr}={quote}{out}{quote}"

    return re.sub(r"""\b(src|href)=(["'])([^"']+)\2""", sub_attr, text)


def main() -> int:
    mode = sys.argv[1] if len(sys.argv) > 1 else ""
    files = collect()
    if not files:
        print("stamp-version: no source files found", file=sys.stderr)
        return 1

    ver = None if mode == "--strip" else version(files)
    changed = []

    for f in files:
        before = f.read_text(encoding="utf-8")
        fn = rewrite_html if f.suffix == ".html" else rewrite
        after = fn(before, ver)
        if after != before:
            changed.append(f.relative_to(ROOT).as_posix())
            if mode != "--check":
                f.write_text(after, encoding="utf-8")

    label = "strip" if ver is None else ver
    verb = "would update" if mode == "--check" else "updated"
    print(f"stamp-version [{label}]: {verb} {len(changed)} of {len(files)} files")
    for c in changed:
        print(f"  {c}")
    return 1 if (mode == "--check" and changed) else 0


if __name__ == "__main__":
    raise SystemExit(main())
