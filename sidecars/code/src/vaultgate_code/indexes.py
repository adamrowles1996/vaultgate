"""The indexes a query reads: chosen or built first, then loaded, and merged when several.

A query for some of the content types reads any variant that holds them (`narrow` limits the
answer), so a second variant is built only when no built one does. Every variant a query needs is
built, in the build child, one flight per snapshot and variant, before any is loaded: a build can
take minutes, and an index held meanwhile is memory the build does not have.

Then one query at a time loads what it reads from disk, into the memory budget
(`vaultgate_code.memory`); several are merged as `semble`'s MCP server merges repositories, and
the merge is kept too. A merge that would not fit in the memory left under the deployment's limit,
a running build's share left alone, is refused before it starts. One index is never refused.
"""

from __future__ import annotations

import shutil
from collections.abc import Sequence
from dataclasses import dataclass
from typing import TYPE_CHECKING, Any

from vaultgate_code import engine, narrow, rules
from vaultgate_code.errors import search_too_large
from vaultgate_code.extract import Abandoned
from vaultgate_code.memory import Name, resident_bytes
from vaultgate_code.service import Service, abandoned

if TYPE_CHECKING:
    from semble import SembleIndex

    from vaultgate_code.snapshot import Snapshot

# Memory as a multiple of an index's size on disk, measured with semble 0.9.2: what a loaded index
# keeps, what loading it takes at its peak, and what `SembleIndex.merge` allocates at its peak
# beyond the loaded parts (2.45, for two and for four indexes of 247 MB).
LOADED = 1.1
LOAD_PEAK = 1.65
MERGE_PEAK = 2.5


@dataclass(frozen=True)
class Part:
    """One index of a query: its snapshot, and the variant of it that is read."""

    label: str
    snapshot: Snapshot
    variant: str
    info: dict[str, Any]

    @property
    def name(self) -> Name:
        """The variant's name among the loaded indexes."""
        return ((self.snapshot.key, self.variant),)

    @property
    def size(self) -> int:
        """The variant's size on disk."""
        return int(self.info["storage_bytes"])


def part(service: Service, label: str, snapshot: Snapshot, content: tuple[str, ...]) -> Part:
    """The variant of `snapshot` to read for `content`, built when none holds it."""
    name = _holding(service, snapshot, content)
    if name is None:
        name = rules.variant_name(content)
        info = service.flights.run(
            ("variant", snapshot.key, name), lambda: build_on_demand(service, snapshot, content)
        )
        return Part(label, snapshot, name, info)
    return Part(label, snapshot, name, snapshot.variants[name])


def _holding(service: Service, snapshot: Snapshot, content: Sequence[str]) -> str | None:
    """A built variant that holds `content`: a loaded one if there is one, then the smallest."""
    holding = [name for name in list(snapshot.variants) if set(content) <= set(name.split("+"))]
    return min(
        holding,
        key=lambda name: (
            service.loaded.get(((snapshot.key, name),)) is None,
            snapshot.variants[name]["storage_bytes"],
        ),
        default=None,
    )


def is_exact(parts: Sequence[Part], content: tuple[str, ...]) -> bool:
    """True when every index read holds the content asked for and nothing else."""
    return all(p.variant == rules.variant_name(content) for p in parts)


def build_on_demand(
    service: Service, snapshot: Snapshot, content: tuple[str, ...]
) -> dict[str, Any]:
    """Build a variant a query needs into its snapshot; a flight that joins late finds it built."""
    name = rules.variant_name(content)
    known = snapshot.variants.get(name)
    if known is not None:
        return known
    store = service.store
    with service.building():
        staged = store.staging()
        try:
            tree = store.path(snapshot.key) / "tree"
            info = service.build_variant(snapshot, tree, staged / name, content, None)
            store.add_variant(snapshot, name, staged / name, info)
        except Abandoned:
            raise abandoned(snapshot.key) from None
        finally:
            shutil.rmtree(staged, ignore_errors=True)
    return info


def gathered(
    service: Service, parts: Sequence[Part], content: tuple[str, ...]
) -> SembleIndex | None:
    """The one index the query searches, loaded and merged as needed; None when all are empty.

    Of one repository it may hold more than `content`; a merge holds nothing else.
    """
    present = [p for p in parts if p.info["chunks"]]
    if not present:
        return None
    name: Name = present[0].name
    if len(parts) > 1:
        name = tuple((p.snapshot.key, rules.variant_name(content), p.label) for p in present)
    known = service.loaded.get(name)
    if known is not None:
        return known
    with service.loaded.loading:
        if len(parts) == 1:
            return _load(service, present[0], {name})
        return service.loaded.get(name) or _merge(service, present, content, name)


def _load(service: Service, wanted: Part, protect: set[Name]) -> SembleIndex:
    """Load a built variant, measuring its size as the growth in resident memory."""
    loaded = service.loaded
    known = loaded.get(wanted.name)
    if known is not None:
        return known
    loaded.reserve(wanted.size, int(wanted.size * LOAD_PEAK), protect)
    before = resident_bytes()
    directory = service.store.path(wanted.snapshot.key) / "variants" / wanted.variant
    index = engine.load_variant(str(directory))
    loaded.trim()  # what loading used beyond the index itself, up to half its size again
    loaded.put(wanted.name, index, max(resident_bytes() - before, wanted.size), protect)
    return index


def _admit(service: Service, need: float, protect: set[Name]) -> None:
    """Refuse a merge that needs more than is free or can be freed."""
    room = service.room()
    if room is not None and need > room + service.loaded.unprotected(protect):
        raise search_too_large()


def _merge(
    service: Service, present: Sequence[Part], content: tuple[str, ...], name: Name
) -> SembleIndex | None:
    """Several indexes merged as semble's MCP server merges repositories.

    What an index holds beyond `content` is cut away before the merge, and the index may go.
    """
    loaded = service.loaded
    exact = [p for p in present if is_exact([p], content)]
    protect = {p.name for p in exact}
    unloaded = sum(p.size for p in exact if loaded.get(p.name) is None)
    floor = sum(p.size for p in exact)
    _admit(service, unloaded * LOADED + floor * MERGE_PEAK, protect)
    pieces = [(p.label, _load(service, p, protect)) for p in exact]
    for p in present:
        if p in exact:
            continue
        piece, size = _cut(service, p, content, protect)
        floor += size
        if piece.chunks:
            pieces.append((p.label, piece))
        _admit(service, floor * MERGE_PEAK, protect)
    if not pieces:
        return None
    loaded.reserve(floor, int(floor * MERGE_PEAK), protect)
    before = resident_bytes()
    merged = engine.merge(pieces)
    loaded.put(name, merged, max(resident_bytes() - before, floor), protect)
    return merged


def _cut(
    service: Service, wanted: Part, content: tuple[str, ...], protect: set[Name]
) -> tuple[SembleIndex, int]:
    """What `wanted` holds of `content`, and its share of the size on disk."""
    whole = _load(service, wanted, protect | {wanted.name})
    piece = narrow.extracted(whole, engine.content_types(content))
    return piece, wanted.size * len(piece.chunks) // len(whole.chunks)
