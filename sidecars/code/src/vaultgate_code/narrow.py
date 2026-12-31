"""A search for some of the content types answered from an index that holds more of them.

`semble` scores a chunk by its own vector and its own sparse weights, and turns scores into ranks
among the chunks it is allowed to look at. So an index of every content type, looked at through a
selection of one, ranks what an index of that one alone would, and no second index has to be
built, kept on disk or loaded beside the first. `ranked` is `SembleIndex.search` with that
selection. A merge of several repositories copies what it is given, so `extracted` cuts out the
part to merge first. `tests/test_narrow.py` holds both to the answers of an index built alone.
"""

# cspell:ignore rerank
from __future__ import annotations

from collections.abc import Iterator, Sequence
from pathlib import PurePosixPath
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


def excluded_extensions(content: Sequence[ContentType]) -> frozenset[str]:
    """The extensions `semble` indexes for the other content types and not for these.

    A file a `.gitignore` re-includes is indexed by `semble` for every selection, so an index of
    documents alone may hold a script. Here such a file answers for its own type only, or for
    every type when it has none.
    """
    return frozenset(get_extensions(list(ContentType))) - frozenset(get_extensions(content))


def _extension(file_path: str) -> str:
    return PurePosixPath(file_path).suffix.lower()


def holds(file_path: str, content: Sequence[ContentType]) -> bool:
    """True when an index of `content` alone would hold the file."""
    return _extension(file_path) not in excluded_extensions(content)


def positions(index: SembleIndex, content: Sequence[ContentType]) -> Positions:
    """The positions of the chunks an index of `content` alone would hold, in order."""
    excluded = excluded_extensions(content)
    files = index._file_mapping  # noqa: SLF001 - semble's file to positions map
    kept = [ids for path, ids in files.items() if _extension(path) not in excluded]
    return np.sort(np.concatenate(kept)) if kept else np.zeros(0, dtype=np.int_)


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
        index._semantic_index,  # noqa: SLF001
        index._sparse_index,  # noqa: SLF001
        cast("list[Chunk]", _Selected(index.chunks, held)),
        top_k,
        selector=selector,
        rerank=ContentType.CODE in content,
    )


def extracted(index: SembleIndex, content: Sequence[ContentType]) -> SembleIndex:
    """The index of `content` alone, cut out of one that holds more; it shares only the chunks."""
    held = positions(index, content)
    sparse = index._sparse_index  # noqa: SLF001
    place = np.full(len(index.chunks), -1, dtype=np.int32)
    place[held] = np.arange(held.size, dtype=np.int32)
    documents = place[sparse._posting_docs]  # noqa: SLF001 - postings, grouped by token
    kept = documents >= 0
    before = np.concatenate([[0], np.cumsum(kept)])  # how many are kept before each posting
    return SembleIndex(
        index.model,
        SparseIndex(
            [sparse.doc_order[position] for position in held],
            before[sparse._offsets],  # noqa: SLF001
            documents[kept],
            sparse._posting_weights[kept],  # noqa: SLF001
        ),
        SelectableBasicBackend(index._semantic_index.vectors[held], BasicArgs()),  # noqa: SLF001
        [index.chunks[position] for position in held],
        index._model_path,  # noqa: SLF001
        content=content,
    )
