"""Build a fresh sparse index in much less memory than `semble` does, with the same result.

`semble` 0.9.2 encodes every chunk in one call and then sorts all the postings at once, through
64-bit copies of each column. For a large repository that is the build's memory peak, and it can
pass the sidecar's limit. Here the chunks are encoded a batch at a time, and the postings are put
in token order by a sparse matrix conversion, which needs little more than the arrays it returns.
Both keep the postings of one token in the order the chunks were added, so the index is the same,
bit for bit; `tests/test_postings.py` compares the two over real source code.

`vaultgate_code.engine` puts `set_doc_order` in place of `semble`'s own.
"""
# cspell:ignore fromiter indptr tocsc

from __future__ import annotations

from itertools import batched

import numpy as np
import scipy.sparse  # type: ignore[import-untyped]
import semble.index.sparse_index as semble_sparse
from semble.index.sparse_index import SparseIndex

BATCH = 8192

semble_set_doc_order = SparseIndex.set_doc_order


def set_doc_order(self: SparseIndex, chunk_ids: list[str]) -> None:
    """Stand in for `SparseIndex.set_doc_order`.

    An index that already holds documents, or was given none, is left to `semble`: the sidecar
    builds every index afresh, so neither is a large build.
    """
    pending = self._pending
    if self._positions or not pending:
        semble_set_doc_order(self, chunk_ids)
        return
    target = {chunk_id: place for place, chunk_id in enumerate(chunk_ids)}
    if len(target) != len(chunk_ids) or target.keys() != pending.keys():
        raise ValueError("Document order must list every indexed document exactly once")
    places = np.fromiter((target[chunk_id] for chunk_id in pending), np.int32, len(target))
    model = semble_sparse.load_sparse_model()
    encoded = [
        model.encode_document(list(texts), max_length=None)
        for texts in batched(pending.values(), BATCH)
    ]
    by_chunk = scipy.sparse.vstack(encoded, format="csr")
    encoded.clear()  # the batches are not needed beside the conversion
    by_token = by_chunk.tocsc()
    del by_chunk
    self._set_state(
        chunk_ids,
        by_token.indptr.astype(np.int64),
        places[by_token.indices],
        by_token.data.astype(np.float32, copy=False),
    )
