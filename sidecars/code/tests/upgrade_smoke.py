# cspell:ignore getrusage RUSAGE
"""Index a real git archive, search/read it, then reload it within the default budget.

Run from sidecars/code with PYTHONPATH=src:tests:
    uv run --frozen python tests/upgrade_smoke.py ARCHIVE COMMIT MODEL GRAMMARS

ARCHIVE is `git archive --format=tar.gz --prefix=repo/ COMMIT` output. This harness uses
the sidecar's extraction, spawned builder, persisted indexes and query handlers; no live
service, credential, production state or deployment is involved.
"""

from __future__ import annotations

import json
import resource
import sys
import tempfile
from pathlib import Path
from typing import Any

import archives
from conftest import Clock, config_for
from vaultgate_code import engine, fetch_model, grammars, query
from vaultgate_code.memory import load_trim, resident_bytes
from vaultgate_code.service import Service


def report(value: dict[str, Any]) -> None:
    """Emit raw evidence immediately, even while the archive build is running."""
    sys.stdout.write(json.dumps(value) + "\n")
    sys.stdout.flush()


def main() -> None:
    """Print the build, search/read and memory evidence, failing on any missing proof."""
    archive, commit, model, grammar_dir = sys.argv[1:]
    manifest = fetch_model.verify_dir(Path(model))
    bundle = grammars.use(Path(grammar_dir))
    engine.check_semble()
    engine.check_chunking()
    engine.use_model(model)
    with tempfile.TemporaryDirectory(prefix="vaultgate-upgrade-") as temporary:
        config = config_for(Path(temporary) / "state", Path(model), Path(grammar_dir))
        service = Service(config, manifest, bundle, Clock(), load_trim())
        service.store.reconcile()
        with Path(archive).open("rb") as source:
            built = service.put("real-repo", archives.header(commit=commit), source)
        report({"build": built})
        request = {
            "indexes": [{"key": "real-repo", "label": "real-repo"}],
            "content": ["code"],
            "query": "verify JSON runtime unpatched orjson distribution",
            "top_k": 5,
            "max_snippet_lines": 4,
        }
        found = query.search(service, request)
        assert found["results"], found
        path = "sidecars/code/src/vaultgate_code/json_runtime.py"
        assert any(result["file_path"] == path for result in found["results"]), found
        text = query.read(service, {"key": "real-repo", "file_path": path, "max_lines": 80})
        assert 'metadata.distribution("orjson")' in text["text"], text
        report({"code_search": found, "code_read": text})
        loaded = service.loaded.usage()
        budget = service.loaded.budget
        assert 0 < loaded[1] <= budget == 1_073_741_824, (loaded, budget)
        service.runner.stop()
        service.loaded.drop_key("real-repo")
        restarted = Service(config, manifest, bundle, Clock(), load_trim())
        restarted.store.reconcile()
        try:
            again = query.search(restarted, request)
            assert again == found, (again, found)
            reloaded = restarted.loaded.usage()
            assert 0 < reloaded[1] <= budget, reloaded
            report(
                {
                    "persisted_reload": "identical results and build timestamps",
                    "loaded_bytes": loaded[1],
                    "reloaded_bytes": reloaded[1],
                    "budget_bytes": budget,
                    "parent_rss_bytes": resident_bytes(),
                    "parent_peak_rss_kib": resource.getrusage(resource.RUSAGE_SELF).ru_maxrss,
                    "child_peak_rss_kib": resource.getrusage(resource.RUSAGE_CHILDREN).ru_maxrss,
                }
            )
        finally:
            restarted.runner.stop()


if __name__ == "__main__":
    main()
