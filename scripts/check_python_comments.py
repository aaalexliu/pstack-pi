"""Fails on each `#` comment in the Python files named, but for a `#!` first line and a bare tool directive."""

from __future__ import annotations

import re
import sys
import tokenize
from pathlib import Path

TYPE_IGNORE = r"type: ignore(\[[\w-]+(, ?[\w-]+)*\])?"
NOQA = r"noqa(: [A-Z]+\d+(, ?[A-Z]+\d+)*)?"
PYRIGHT_IGNORE = r"pyright: ignore(\[\w+(, ?\w+)*\])?"
PYRIGHT_SETTING = r"(basic|standard|strict|\w+=\w+)"
PYRIGHT_SETTINGS = rf"pyright: {PYRIGHT_SETTING}(, ?{PYRIGHT_SETTING})*"
DIRECTIVE = re.compile(rf"# ({TYPE_IGNORE}|{NOQA}|{PYRIGHT_IGNORE}|{PYRIGHT_SETTINGS})")


def comments(path: Path) -> list[str]:
    """Each comment in the file that the rule forbids, as `path:line: comment`."""
    with path.open("rb") as file:
        found = [token for token in tokenize.tokenize(file.readline) if token.type == tokenize.COMMENT]
    return [
        f"{path}:{token.start[0]}: {token.string}"
        for token in found
        if not DIRECTIVE.fullmatch(token.string) and not (token.start == (1, 0) and token.string.startswith("#!"))
    ]


if __name__ == "__main__":
    forbidden = [comment for name in sys.argv[1:] for comment in comments(Path(name))]
    if forbidden:
        print("\n".join(forbidden))
        sys.exit("Say it in a name, a type or a README instead of a comment.")
