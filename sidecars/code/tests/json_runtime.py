"""Probe dependency imports in a fresh interpreter, without a JSON compatibility shim."""

from __future__ import annotations

import importlib
import importlib.util
import json
import sys
from importlib.metadata import PackageNotFoundError, distribution, version


def main() -> None:
    """Both import orders work with neither the vulnerable distribution nor the shim."""
    importlib.import_module(sys.argv[1])
    for name in ("semble", "vicinity"):
        importlib.import_module(name)
    for name in ("orjson", "meteorjson"):
        try:
            distribution(name)
        except PackageNotFoundError:
            pass
        else:
            raise AssertionError(f"{name} must not be installed")
        assert importlib.util.find_spec(name) is None
        assert name not in sys.modules
    sys.stdout.write(json.dumps({name: version(name) for name in ("semble", "vicinity")}))


if __name__ == "__main__":
    main()
