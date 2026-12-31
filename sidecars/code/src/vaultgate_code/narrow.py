"""A search for some of the content types answered from an index that holds more of them.

`semble` scores a chunk by its own vector and its own sparse weights, and turns scores into ranks
among the chunks it is allowed to look at. So an index of every content type, looked at through a
selection of one, ranks what an index of that one alone would, and no second index has to be
built, kept on disk or loaded beside the first. `ranked` and `related` are `SembleIndex.search` and
`find_related` with that selection. A merge of several repositories copies what it is given, so
`extracted` cuts out the part to merge first. `tests/test_narrow.py` holds all three to the answers
of an index built alone.

None of them copies the index to look at a part of it: beside a build there is no room for that.
"""

# cspell:ignore argpartition rerank
from __future__ import annotations

import json
from collections.abc import Iterator, Sequence
from pathlib import Path, PurePosixPath
from typing import cast

import numpy as np
import numpy.typing as npt
from semble import ContentType, SearchResult, SembleIndex
from semble.index.dense import SelectableBasicBackend
from semble.index.files import get_extensions
from semble.index.sparse_index import SparseIndex
from semble.search import search
from semble.types import Chunk
from vicinity.backends.basic import BasicArgs

Positions = npt.NDArray[np.int_]
BLOCK = 1 << 20  # postings looked at together


class _Selected(Sequence[Chunk]):
    """Every chunk of an index by position, but only the selected ones when they are scanned.

    `semble` looks up the chunk at a position it was allowed to rank, and scans them all for
    definitions of a symbol the query names; the scan must not bring back another content type.
    """

    def __init__(self, chunks: Sequence[Chunk], positions: Positions) -> None:
        self._chunks = chunks
        self._positions = positions

    def __len__(self) -> int:
        return len(self._chunks)

    def __getitem__(self, position: int) -> Chunk:  # type: ignore[override]
        return self._chunks[position]

    def __iter__(self) -> Iterator[Chunk]:
        return (self._chunks[position] for position in self._positions)


class _Dense:
    """`semble`'s dense index, asked for the nearest among some positions.

    `semble` copies the vectors of a selection before it compares them, hundreds of megabytes for
    a large one. Comparing every vector and then selecting gives the same distances.
    """

    def __init__(self, dense: SelectableBasicBackend) -> None:
        self._dense = dense

    def query(
        self, vectors: npt.NDArray[np.float32], k: int, selector: Positions
    ) -> list[tuple[Positions, npt.NDArray[np.float32]]]:
        """The `k` nearest of `selector` to each vector, nearest first, and their distances."""
        count = min(k, len(selector))
        found = []
        for row in self._dense._dist(vectors):  # noqa: SLF001 - semble's cosine distance
            distances = row[selector]
            nearest = np.argpartition(distances, kth=count - 1)[:count]
            nearest = nearest[np.argsort(distances[nearest])]
            found.append((selector[nearest], distances[nearest]))
        return found


def _extension(file_path: str) -> str:
    return PurePosixPath(file_path).suffix.lower()


def excluded_extensions(content: Sequence[ContentType]) -> frozenset[str]:
    """The extensions `semble` indexes for the other content types and not for these.

    A file a `.gitignore` re-includes is indexed by `semble` for every selection, so an index of
    documents alone may hold a script. Here such a file answers for its own type only, or for
    every type when it has none.
    """
    return frozenset(get_extensions(list(ContentType))) - frozenset(get_extensions(content))


def holds(file_path: str, content: Sequence[ContentType]) -> bool:
    """True when the file is found under one of these content types."""
    return _extension(file_path) not in excluded_extensions(content)


def positions(index: SembleIndex, content: Sequence[ContentType]) -> Positions:
    """The positions of the chunks an index of `content` alone would hold, in order."""
    excluded = excluded_extensions(content)
    files = index._file_mapping  # noqa: SLF001 - semble's file to positions map
    kept = [ids for path, ids in files.items() if _extension(path) not in excluded]
    return np.sort(np.concatenate(kept)) if kept else np.zeros(0, dtype=np.int_)


def counted(directory: Path, content: Sequence[ContentType]) -> int:
    """How many chunks of a saved index are of `content`, without loading it."""
    files = json.loads((directory / "metadata.json").read_bytes())["files"]
    excluded = excluded_extensions(content)
    return sum(entry["count"] for path, entry in files.items() if _extension(path) not in excluded)


def ranked(
    index: SembleIndex,
    content: Sequence[ContentType],
    query: str,
    top_k: int,
    paths: list[str] | None,
    languages: list[str] | None,
) -> list[SearchResult]:
    """Rank what an index of `content` alone would, for a query `semble` would answer."""
    held = positions(index, content)
    if not held.size or not query.strip():
        return []
    asked = index._get_selector_vector(languages, paths)  # noqa: SLF001 - semble's own filter
    # As in semble, a filter nothing matches is no filter.
    chosen = held if asked is None else np.intersect1d(asked, held)
    selector = chosen if chosen.size else held
    return search(
        query,
        index.model,
        cast("SelectableBasicBackend", _Dense(index._semantic_index)),  # noqa: SLF001
        index._sparse_index,  # noqa: SLF001
        cast("list[Chunk]", _Selected(index.chunks, held)),
        top_k,
        selector=selector,
        rerank=ContentType.CODE in content,
    )


def related(
    index: SembleIndex, content: Sequence[ContentType], seed: Chunk, top_k: int
) -> list[SearchResult]:
    """The chunks an index of `content` alone finds related to one of its own."""
    if seed.language:  # as semble: its own language, which is of one content type
        alike = index._get_selector_vector(filter_languages=[seed.language])  # noqa: SLF001
        held = cast("Positions", alike)
    else:
        held = positions(index, content)
    vectors = index.model.encode([seed.content])
    [(nearest, distances)] = _Dense(index._semantic_index).query(  # noqa: SLF001
        vectors, top_k + 1, held
    )
    found = [
        SearchResult(chunk=index.chunks[position], score=1.0 - float(distance))
        for position, distance in zip(nearest, distances, strict=True)
    ]
    return [result for result in found if result.chunk != seed][:top_k]


def extracted(index: SembleIndex, content: Sequence[ContentType]) -> SembleIndex:
    """The index of `content` alone, cut out of one that holds more; it shares only the chunks."""
    held = positions(index, content)
    chunks = [index.chunks[position] for position in held]
    whole = index._semantic_index.vectors  # noqa: SLF001
    dense = SelectableBasicBackend(whole[:0], BasicArgs())
    dense._vectors = whole[held]  # noqa: SLF001 - given to it, they would be copied once more
    return SembleIndex(
        index.model,
        _extracted_postings(index._sparse_index, held),  # noqa: SLF001
        dense,
        chunks,
        index._model_path,  # noqa: SLF001
        content=content,
    )


def _extracted_postings(sparse: SparseIndex, held: Positions) -> SparseIndex:
    """The postings of the documents at `held`, renumbered, still grouped by token."""
    postings, offsets = sparse._posting_docs, sparse._offsets  # noqa: SLF001
    place = np.full(len(sparse.doc_order), -1, dtype=np.int32)
    place[held] = np.arange(held.size, dtype=np.int32)
    kept = np.zeros(len(postings), dtype=np.bool_)
    parts = [np.zeros(0, dtype=np.int32)]
    starts = np.zeros(len(offsets), dtype=np.int64)  # how many are kept before each token's
    before = 0
    # A block at a time: wider numbers for every posting at once would outweigh the index.
    for start in range(0, len(postings), BLOCK):
        places = place[postings[start : start + BLOCK]]
        keep = places >= 0
        kept[start : start + BLOCK] = keep
        parts.append(places[keep])
        running = before + np.concatenate([[0], np.cumsum(keep)])
        here = (offsets >= start) & (offsets <= start + len(keep))
        starts[here] = running[offsets[here] - start]
        before = int(running[-1])
    return SparseIndex(
        [sparse.doc_order[position] for position in held],
        starts,
        np.concatenate(parts),
        sparse._posting_weights[kept],  # noqa: SLF001
    )
