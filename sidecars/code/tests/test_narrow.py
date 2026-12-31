"""A content type answered from the index of every type (ACT-107; `vaultgate_code.narrow`)."""

from __future__ import annotations

import itertools
from typing import Any

import numpy as np
import pytest
from semble import ContentType, SembleIndex

import archives
import repo
from conftest import ServiceFactory, put
from vaultgate_code import engine, indexes, narrow, query
from vaultgate_code.errors import ApiError
from vaultgate_code.service import Service

WHOLE = "code+docs+config"
WHOLE_LIST = ["code", "docs", "config"]
TYPES = [["code"], ["docs"], ["config"], ["code", "docs"], ["docs", "config"]]
QUERIES = [
    "invoice total and tax",
    "RefundError",
    "createInvoice",
    "refresh token",
    "README",
    "tax",
]


def variant(service: Service, content: list[str], key: str = "acme") -> SembleIndex:
    """The snapshot's index of exactly `content`, built if it is not there."""
    snapshot = service.store.get(key)
    assert snapshot is not None
    indexes.build_on_demand(service, snapshot, tuple(content))
    name = "+".join(content)
    return engine.load_variant(str(service.store.path(key) / "variants" / name))


@pytest.fixture
def acme(make_service: ServiceFactory) -> Service:
    """The fixture repository with the index of every type only."""
    service = make_service()
    put(service, "acme", variants=[["code", "docs", "config"]])
    return service


def test_one_type_ranks_as_an_index_of_it_alone(acme: Service) -> None:
    """ACT-107: same chunks, same order, same scores, with and without semble's filters."""
    whole = variant(acme, ["code", "docs", "config"])
    filters: list[tuple[list[str] | None, list[str] | None]] = [
        (None, None),
        (["docs/billing.md", "src/billing/refund.py"], None),
        (None, ["python", "markdown"]),
        (["no/such.file"], None),  # as in semble, a filter nothing matches is no filter
    ]
    for content in TYPES:
        alone, types = variant(acme, content), engine.content_types(content)
        held = narrow.positions(whole, types)
        piece = narrow.extracted(whole, types)
        assert [whole.chunks[position] for position in held] == alone.chunks == piece.chunks
        assert piece.content == tuple(types)
        for text, (paths, languages) in itertools.product(QUERIES, filters):
            expected = alone.search(text, 5, filter_paths=paths, filter_languages=languages)
            found = narrow.ranked(whole, types, text, 5, paths, languages)
            assert engine.render(found, None) == engine.render(expected, None), (content, text)
            cut = piece.search(text, 5, filter_paths=paths, filter_languages=languages)
            assert engine.render(cut, None) == engine.render(expected, None), (content, text)


def test_nothing_of_the_type_or_nothing_asked_finds_nothing(make_service: ServiceFactory) -> None:
    """ACT-107: a repository without documents answers a search of them with no results."""
    service = make_service()
    put(service, "acme", [archives.file("a.py", "def tax():\n    return 1\n")])
    whole = variant(service, ["code", "docs", "config"])
    assert narrow.ranked(whole, [ContentType.DOCS], "tax", 5, None, None) == []
    assert narrow.ranked(whole, [ContentType.CODE], " ", 5, None, None) == []


def test_a_script_a_gitignore_names_is_not_a_document(make_service: ServiceFactory) -> None:
    """ACT-107: semble puts a re-included file in every index; here it answers for its type."""
    service = make_service()
    members = [
        archives.file(".gitignore", "*.js\n!kept.js\n!plain.unknown\n"),
        archives.file("kept.js", "export const invoiceTax = 1;\n"),
        archives.file("plain.unknown", "invoice tax, of no type\n"),
        archives.file("a.md", "# Tax\n\nInvoice tax is added.\n"),
    ]
    put(service, "acme", members, variants=[["code", "docs", "config"]])
    whole = variant(service, ["code", "docs", "config"])
    found = narrow.ranked(whole, [ContentType.DOCS], "invoice tax", 9, None, None)
    assert {result.chunk.file_path for result in found} == {"a.md", "plain.unknown"}


def ask(service: Service, *keys: str, content: list[str], **more: Any) -> dict[str, Any]:
    """A search, or with `file_path` the chunks related to one, over some snapshots."""
    body = {
        "indexes": [{"key": key, "label": key} for key in keys],
        "content": content,
        "top_k": 4,
        "max_snippet_lines": 0,
        **more,
    }
    return (query.related if "file_path" in more else query.search)(service, body)


def test_queries_read_the_whole_index_and_build_no_other(acme: Service) -> None:
    """ACT-107, ACT-108: search and related, over one repository or merged ones."""
    put(acme, "code-only", variants=[["code"]])
    found = ask(acme, "acme", content=["docs"], query="invoice tax")
    assert {entry["file_path"] for entry in found["results"]} <= {
        "README.md",
        "docs/billing.md",
        "docs/auth.md",
    }
    assert found["variants"][0]["variant"] == WHOLE
    merged = ask(acme, "acme", "code-only", content=["code"], query="refund")
    assert {entry["label"] for entry in merged["results"]} == {"acme", "code-only"}
    assert all(entry["language"] in {"python", "typescript"} for entry in merged["results"])
    assert [used["variant"] for used in merged["variants"]] == [WHOLE, "code"]
    seed = {"file_path": "docs/billing.md", "line": 1}
    near = ask(acme, "acme", content=["docs"], **seed)
    assert {entry["language"] for entry in near["results"]} == {"markdown"}
    with pytest.raises(ApiError) as caught:
        ask(acme, "acme", content=["code"], **seed)
    assert caught.value.code == "chunk_not_found"
    snapshot = acme.store.get("acme")
    assert snapshot is not None
    assert set(snapshot.variants) == {WHOLE}


def test_the_index_already_loaded_is_read_first(acme: Service) -> None:
    """ACT-107: of the variants that hold the type, a loaded one, then the smallest."""
    variant(acme, ["code"])
    assert ask(acme, "acme", content=["code"], query="tax")["variants"][0]["variant"] == "code"
    acme.loaded.release()
    ask(acme, "acme", content=["docs"], query="tax")  # loads the whole
    assert ask(acme, "acme", content=["code"], query="tax")["variants"][0]["variant"] == WHOLE


def test_a_merge_holds_only_what_was_asked(acme: Service, monkeypatch: pytest.MonkeyPatch) -> None:
    """ACT-107: the rest is cut away first, so a small search of large repositories fits."""
    put(acme, "other", variants=[["code", "docs", "config"]])
    put(acme, "bare", [archives.file("a.py", "def tax():\n    return 1\n")], variants=[WHOLE_LIST])
    merged: list[list[int]] = []
    real = engine.merge

    def merging(parts: Any) -> Any:
        merged.append([len(index.chunks) for _, index in parts])
        return real(parts)

    monkeypatch.setattr(engine, "merge", merging)
    found = ask(acme, "acme", "other", "bare", content=["docs"], query="invoice tax")
    assert {entry["label"] for entry in found["results"]} == {"acme", "other"}
    whole = variant(acme, WHOLE_LIST)
    documents = narrow.positions(whole, [ContentType.DOCS]).size
    assert merged == [[documents, documents]]
    assert ask(acme, "acme", "other", "bare", content=["docs"], query="refund")["results"]
    assert len(merged) == 1  # kept, under the content it holds
    ask(acme, "acme", "other", "bare", content=["config"], query="tax")
    assert len(merged) == 2
    put(acme, "bare-too", [archives.file("b.py", "TAX = 1\n")], variants=[WHOLE_LIST])
    assert ask(acme, "bare", "bare-too", content=["docs"], query="tax")["results"] == []


def test_a_cut_that_does_not_fit_is_refused_before_anything_is_loaded(
    make_service: ServiceFactory, monkeypatch: pytest.MonkeyPatch
) -> None:
    """ACT-107: what a merge takes is known from the indexes on disk."""
    free = [1 << 30]
    service = make_service(free_bytes=lambda: free[0])
    for key in ("a", "b"):
        put(service, key, variants=[WHOLE_LIST])
    loads: list[str] = []
    real = engine.load_variant

    def loading(directory: str) -> SembleIndex:
        loads.append(directory)
        return real(directory)

    monkeypatch.setattr(engine, "load_variant", loading)
    free[0] = 0
    with pytest.raises(ApiError) as caught:
        ask(service, "a", "b", content=["code"], query="tax")
    assert (caught.value.code, loads) == ("search_too_large", [])
    free[0] = 1 << 30
    assert ask(service, "a", "b", content=["code"], query="tax")["results"]
    assert len(loads) == 2


def test_an_index_with_nothing_asked_for_is_not_loaded(
    acme: Service, monkeypatch: pytest.MonkeyPatch
) -> None:
    """ACT-107: its files say so; and an index in use for a cut is not dropped for the cut."""
    put(acme, "bare", [archives.file("a.py", "def tax():\n    return 1\n")], variants=[WHOLE_LIST])
    acme.loaded.budget = 1
    real = narrow.extracted
    rooms: list[tuple[int, int]] = []
    reserve = acme.loaded.reserve

    def cutting(index: SembleIndex, content: Any) -> SembleIndex:
        assert acme.loaded.get((("acme", WHOLE),)) is index
        return real(index, content)

    def reserving(size: int, peak: int) -> None:
        rooms.append((size, peak))
        reserve(size, peak)

    monkeypatch.setattr(narrow, "extracted", cutting)
    monkeypatch.setattr(acme.loaded, "reserve", reserving)
    found = ask(acme, "acme", "bare", content=["docs"], query="invoice tax")
    assert {entry["label"] for entry in found["results"]} == {"acme"}
    (loaded, load_peak), (_, cut_peak), (merged, merge_peak) = rooms  # one load: acme's
    assert load_peak == int(loaded * indexes.LOAD_PEAK)
    assert 0 < merged < cut_peak < loaded
    assert merge_peak == int(merged * indexes.MERGE_PEAK)


def test_a_merge_reads_the_exact_index_when_there_is_one(acme: Service) -> None:
    """ACT-107: nothing has to be cut out of it, even when a larger one is loaded."""
    variant(acme, ["docs"])
    put(acme, "other", variants=[WHOLE_LIST])
    ask(acme, "acme", content=["config"], query="tax")
    alone = ask(acme, "acme", content=["docs"], query="tax")
    assert alone["variants"][0]["variant"] == WHOLE
    found = ask(acme, "acme", "other", content=["docs"], query="tax")
    assert [used["variant"] for used in found["variants"]] == ["docs", WHOLE]


def test_a_definition_in_another_type_is_not_brought_back(make_service: ServiceFactory) -> None:
    """ACT-107: semble adds chunks that define the symbol asked for, wherever they are."""
    service = make_service()
    members = [
        archives.file("use.py", "def paint(widget):\n    return widget.colour\n"),
        archives.file("widget.md", "# Widget\n\nclass Widget holds a colour.\n"),
    ]
    put(service, "acme", members, variants=[WHOLE_LIST])
    whole = variant(service, WHOLE_LIST)
    everything = whole.search("Widget", 5)
    assert everything[0].chunk.file_path == "widget.md"
    held = narrow.positions(whole, [ContentType.CODE])
    assert [chunk.file_path for chunk in narrow._Selected(whole.chunks, held)] == ["use.py"]
    found = narrow.ranked(whole, [ContentType.CODE], "Widget", 5, None, None)
    assert {result.chunk.file_path for result in found} <= {"use.py"}


def test_related_chunks_are_those_of_the_index_alone(make_service: ServiceFactory) -> None:
    """ACT-107: for a seed with a language, and for one with none, which semble does not filter."""
    service = make_service()
    extra = [
        archives.file(".gitignore", "*.unknown\n!plain.unknown\n"),
        archives.file("plain.unknown", "An invoice adds tax at the rate of the customer.\n"),
    ]
    put(service, "acme", [*repo.members(), *extra], variants=[WHOLE_LIST])
    whole = variant(service, WHOLE_LIST)
    for content in (["code"], ["docs"], ["code", "docs"]):
        alone, types = variant(service, content), engine.content_types(content)
        assert any(chunk.language is None for chunk in alone.chunks)
        for seed in alone.chunks:
            expected = engine.render(alone.find_related(seed, top_k=4), None)
            found = engine.render(narrow.related(whole, types, seed, 4), None)
            assert [entry["file_path"] for entry in found] == [e["file_path"] for e in expected]
            assert [entry["score"] for entry in found] == pytest.approx(
                [entry["score"] for entry in expected], abs=1e-5
            )


def test_a_cut_is_the_same_however_many_blocks_it_takes(
    acme: Service, monkeypatch: pytest.MonkeyPatch
) -> None:
    """ACT-107: the postings are looked through a block at a time, and a token may span two."""
    whole = variant(acme, WHOLE_LIST)
    at_once = narrow.extracted(whole, [ContentType.DOCS])._sparse_index
    for block in (1, 7, 64):
        monkeypatch.setattr(narrow, "BLOCK", block)
        cut = narrow.extracted(whole, [ContentType.DOCS])._sparse_index
        for name in ("_offsets", "_posting_docs", "_posting_weights"):
            assert np.array_equal(getattr(cut, name), getattr(at_once, name)), (block, name)
