"""The sparse index the sidecar builds is `semble`'s own, built in less memory (ACT-107)."""
# cspell:ignore usefixtures

from __future__ import annotations

import hashlib
import inspect
import tracemalloc
from collections.abc import Callable
from pathlib import Path

import numpy as np
import pytest
import scipy  # type: ignore[import-untyped]
from semble.index import sparse_index as semble_sparse
from semble.index.sparse_index import SparseIndex

from vaultgate_code import postings

Order = Callable[[SparseIndex, list[str]], None]

CHUNK = 1500  # characters, as long as the chunks `semble` cuts
# What `postings` was written from. A `semble` upgrade that changes any of these must be read
# again: does the replacement still give the same index, and is it still needed?
READ_FROM = {
    "set_doc_order": "ee5d3078215f0c73edbfb0844b3107cf17a140a2441604e3970d8497cf7fa15f",
    "_set_state": "3aaef398c5e920dbcf3520711bd968d8829dab0a76425e7e70a4c4d4fef7aae8",
    "_sort_postings": "f1754db47bef1e2592ff5e3aea1d14059639d7c36af31132bba5f0376dd009a6",
}


def source_code(count: int) -> dict[str, str]:
    """`count` chunks of real source code: the installed scipy, cut into chunk-sized pieces."""
    chunks: dict[str, str] = {}
    root = Path(scipy.__file__).parent
    for path in sorted(root.rglob("*.py")):
        text = path.read_text(encoding="utf-8")
        for start in range(0, len(text), CHUNK):
            chunks[f"{path.relative_to(root)}:{start}"] = text[start : start + CHUNK]
            if len(chunks) == count:
                return chunks
    pytest.fail(f"scipy holds fewer than {count} chunks")


def built(order: Order, chunks: dict[str, str], chunk_ids: list[str]) -> SparseIndex:
    """An index of `chunks`, put in the order of `chunk_ids` by `order`."""
    index = SparseIndex.empty()
    for chunk_id, text in chunks.items():
        index.add_document(chunk_id, text)
    order(index, chunk_ids)
    return index


def assert_same(ours: SparseIndex, semble: SparseIndex) -> None:
    """Every array of the two indexes is equal, its type included."""
    assert ours.doc_order == semble.doc_order
    assert ours._positions == semble._positions
    assert ours._pending == semble._pending == {}
    for name in ("_offsets", "_posting_docs", "_posting_weights"):
        mine, theirs = getattr(ours, name), getattr(semble, name)
        assert mine.dtype == theirs.dtype, name
        assert np.array_equal(mine, theirs), name


@pytest.mark.usefixtures("model_dir")
def test_a_real_sized_index_is_the_one_semble_builds() -> None:
    """More than one batch of real code gives the same index, whatever order is asked for."""
    chunks = source_code(postings.BATCH + 1000)
    added = list(chunks)
    shuffled = [added[place] for place in np.random.default_rng(7).permutation(len(added))]
    for chunk_ids in (added, shuffled):
        ours = built(postings.set_doc_order, chunks, chunk_ids)
        assert_same(ours, built(postings.semble_set_doc_order, chunks, chunk_ids))
        assert len(ours._posting_docs) > len(chunks)


@pytest.mark.usefixtures("model_dir")
def test_it_needs_much_less_memory_than_semble() -> None:
    """The reason for the replacement: without it a large build passes the sidecar's limit."""
    chunks = source_code(postings.BATCH + 1000)

    def peak(order: Order) -> int:
        tracemalloc.start()
        try:
            built(order, chunks, list(chunks))
            return tracemalloc.get_traced_memory()[1]
        finally:
            tracemalloc.stop()

    assert peak(postings.set_doc_order) < 0.6 * peak(postings.semble_set_doc_order)


@pytest.mark.usefixtures("model_dir")
def test_an_index_with_documents_or_with_none_is_left_to_semble() -> None:
    """Adding to an index, and ordering an empty one, give what `semble` gives."""

    def grown(order: Order) -> SparseIndex:
        index = built(order, {"a": "alpha beta", "b": "beta gamma"}, ["b", "a"])
        index.remove_document("a")
        index.add_document("c", "gamma delta")
        order(index, ["c", "b"])
        return index

    assert_same(grown(postings.set_doc_order), grown(postings.semble_set_doc_order))
    empty = built(postings.set_doc_order, {}, [])
    assert_same(empty, built(postings.semble_set_doc_order, {}, []))


@pytest.mark.usefixtures("model_dir")
@pytest.mark.parametrize("chunk_ids", [["a"], ["a", "b", "b"], ["a", "c"]])
def test_an_order_that_does_not_list_every_document_once_is_refused(chunk_ids: list[str]) -> None:
    """The same refusal as `semble`'s, in the same words."""
    refusals = []
    for order in (postings.set_doc_order, postings.semble_set_doc_order):
        with pytest.raises(ValueError, match="exactly once") as refused:
            built(order, {"a": "alpha", "b": "beta"}, chunk_ids)
        refusals.append(str(refused.value))
    assert refusals[0] == refusals[1]


def test_the_sidecar_uses_it() -> None:
    """`engine` has put the replacement in place."""
    assert SparseIndex.set_doc_order is postings.set_doc_order


def test_semble_has_not_changed_what_it_replaces() -> None:
    """Fails on an upgrade that changes the code the replacement was read from."""
    found: dict[str, Callable[..., object]] = {
        "set_doc_order": postings.semble_set_doc_order,
        "_set_state": SparseIndex._set_state,
        "_sort_postings": semble_sparse._sort_postings,
    }
    digests = {
        name: hashlib.sha256(inspect.getsource(function).encode()).hexdigest()
        for name, function in found.items()
    }
    assert digests == READ_FROM
