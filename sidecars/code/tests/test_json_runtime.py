"""A resolving install must not silently reintroduce the unpatched JSON distribution."""
# cspell:ignore syspath

from __future__ import annotations

import os
import subprocess
import sys
from pathlib import Path

import pytest

from vaultgate_code import json_runtime

SIDECAR = Path(__file__).resolve().parents[1]


def installed_original(root: Path) -> Path:
    """An installed-distribution metadata fixture; no vulnerable native code is loaded."""
    metadata = root / "orjson-3.12.0.dist-info"
    metadata.mkdir()
    (metadata / "METADATA").write_text("Metadata-Version: 2.1\nName: orjson\nVersion: 3.12.0\n")
    return root


def test_the_locked_runtime_passes() -> None:
    """The real installed runtime passes both the direct and post-install entry points."""
    json_runtime.verify()
    assert json_runtime.main() == 0


def test_an_installed_original_is_rejected(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Distribution metadata detects the original without importing its native code."""
    monkeypatch.syspath_prepend(str(installed_original(tmp_path)))
    with pytest.raises(json_runtime.JsonRuntimeError, match="must not be installed"):
        json_runtime.verify()


@pytest.mark.parametrize("serve", [False, True])
def test_install_and_serve_stop_on_an_installed_original(tmp_path: Path, *, serve: bool) -> None:
    """Both the post-install check and actual image/systemd boot reject a resolving install."""
    installed_original(tmp_path)
    module = "vaultgate_code" if serve else "vaultgate_code.json_runtime"
    arguments = (
        [
            "serve",
            "--state",
            str(tmp_path / "state"),
            "--model",
            "absent-model",
            "--grammars",
            "absent-grammars",
            "--listen",
            "127.0.0.1:0",
        ]
        if serve
        else []
    )
    finished = subprocess.run(  # noqa: S603 - this interpreter, fixed modules and arguments
        [sys.executable, "-m", module, *arguments],
        env={**os.environ, "PYTHONPATH": os.pathsep.join([str(tmp_path), str(SIDECAR / "src")])},
        capture_output=True,
        text=True,
        check=False,
        timeout=30,
    )
    assert finished.returncode == (2 if serve else 1)
    assert finished.stderr == (
        "vaultgate-code: the unpatched orjson distribution must not be installed\n"
    )
    assert not (tmp_path / "state").exists()
