"""Verify the JSON runtime before serving or accepting a staged installation."""

from __future__ import annotations

import sys
from importlib import metadata


class JsonRuntimeError(RuntimeError):
    """The unpatched distribution is installed."""


def verify() -> None:
    """Require the unpatched distribution to be absent before loading the search engine."""
    try:
        metadata.distribution("orjson")
    except metadata.PackageNotFoundError:
        pass
    else:
        raise JsonRuntimeError("the unpatched orjson distribution must not be installed")


def main() -> int:
    """Check a freshly installed venv before the installer activates it."""
    try:
        verify()
    except JsonRuntimeError as error:
        sys.stderr.write(f"vaultgate-code: {error}\n")
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
