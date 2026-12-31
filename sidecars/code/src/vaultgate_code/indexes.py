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
from pathlib import Path
from typing import TYPE_CHECKING, Any

from vaultgate_code import engine, narrow, rules
from vaultgate_code.errors import search_too_large
from vaultgate_code.extract import Abandoned
from vaultgate_code.memory import Name, resident_bytes
from vaultgate_code.service import Service, abandoned
from vaultgate_code.snapshot import holding

if TYPE_CHECKING:
    from semble import SembleIndex

    from vaultgate_code.snapshot import Snapshot

# Memory as a multiple of an index's size on disk, measured with semble 0.9.2: what a loaded index
# keeps, what loading it takes at its peak, what `SembleIndex.merge` allocates at its peak beyond
# the loaded parts (2.45, for two and for four indexes of 247 MB). Cutting a part out of an index
# allocates at its peak that part's share, and what looking through the whole index takes.
LOADED = 1.1
LOAD_PEAK = 1.65
MERGE_PEAK = 2.5
CUT_PEAK = 1.1
CUT_SCAN = 0.25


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


def part(
    service: Service, label: str, snapshot: Snapshot, content: tuple[str, ...], *, merging: bool
) -> Part:
    """The variant of `snapshot` to read for `content`, built when none holds it."""
    name = _holding(service, snapshot, content, merging=merging)
    if name is None:
        name = rules.variant_name(content)
        info = service.flights.run(
            ("variant", snapshot.key, name), lambda: build_on_demand(service, snapshot, content)
        )
        return Part(label, snapshot, name, info)
    return Part(label, snapshot, name, snapshot.variants[name])


def _holding(
    service: Service, snapshot: Snapshot, content: tuple[str, ...], *, merging: bool
) -> str | None:
    """A built variant that holds `content`: a loaded one if there is one, then the smallest.

    For a merge the one of exactly `content` comes first: nothing has to be cut out of it.
    """
    exact = rules.variant_name(content)
    return min(
        holding(list(snapshot.variants), content),
        key=lambda name: (
            merging and name != exact,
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
    loaded = service.loaded
    if len(parts) == 1:
        [only] = present
        known = loaded.get(only.name)
        if known is not None:
            return known
        with loaded.exclusively({only.name}):
            return _load(service, only)
    name: Name = tuple((p.snapshot.key, rules.variant_name(content), p.label) for p in present)
    known = loaded.get(name)
    if known is not None:
        return known
    exact = [p for p in present if is_exact([p], content)]
    with loaded.exclusively({p.name for p in exact}):
        return loaded.get(name) or _merge(service, present, content, name)


def _directory(service: Service, wanted: Part) -> Path:
    return service.store.path(wanted.snapshot.key) / "variants" / wanted.variant


def _load(service: Service, wanted: Part) -> SembleIndex:
    """Load a built variant, measuring its size as the growth in resident memory."""
    loaded = service.loaded
    known = loaded.get(wanted.name)
    if known is not None:
        return known
    loaded.reserve(wanted.size, int(wanted.size * LOAD_PEAK))
    before = resident_bytes()
    index = engine.load_variant(str(_directory(service, wanted)))
    loaded.trim()  # what loading used beyond the index itself, up to half its size again
    loaded.put(wanted.name, index, max(resident_bytes() - before, wanted.size))
    return index


@dataclass(frozen=True)
class _Cut:
    """What a merge takes of an index that holds more: its share of the size on disk."""

    part: Part
    size: int

    @property
    def peak(self) -> int:
        """What making it allocates, beyond the index it is made from."""
        return int(self.size * CUT_PEAK + self.part.size * CUT_SCAN)


def _cuts(service: Service, parts: Sequence[Part], content: tuple[str, ...]) -> list[_Cut]:
    """The cuts to make, from the largest index on: the first is made with the least beside it.

    An index with nothing of `content` gives none, and is not loaded.
    """
    types = engine.content_types(content)
    cuts = [
        _Cut(p, p.size * narrow.counted(_directory(service, p), types) // p.info["chunks"])
        for p in parts
    ]
    return sorted((cut for cut in cuts if cut.size), key=lambda cut: -cut.part.size)


def _peak(exact: Sequence[Part], unloaded: int, cuts: Sequence[_Cut]) -> float:
    """The most a merge has allocated at any time, beyond the parts already loaded.

    An index to cut from counts whether it is loaded or not: a loaded one is not spare meanwhile,
    though `spare` says so.
    """
    held = unloaded * LOADED
    peaks = [held]
    for cut in cuts:
        whole = cut.part.size
        peaks += [held + whole * LOAD_PEAK, held + whole * LOADED + cut.peak]
        held += cut.size * LOADED
    floor = sum(p.size for p in exact) + sum(cut.size for cut in cuts)
    return max(*peaks, held + floor * MERGE_PEAK)


def _merge(
    service: Service, present: Sequence[Part], content: tuple[str, ...], name: Name
) -> SembleIndex | None:
    """Several indexes merged as semble's MCP server merges repositories.

    What an index holds beyond `content` is cut away before the merge, and the index may go.
    Refused, before anything is loaded, when it needs more than is free or can be freed.
    """
    loaded = service.loaded
    exact = [p for p in present if is_exact([p], content)]
    cuts = _cuts(service, [p for p in present if not is_exact([p], content)], content)
    if not exact and not cuts:
        return None
    unloaded = sum(p.size for p in exact if loaded.get(p.name) is None)
    loaded.await_leaving()
    room = service.room()
    if room is not None and _peak(exact, unloaded, cuts) > room + loaded.spare():
        raise search_too_large()
    pieces = [(p.label, _load(service, p)) for p in exact]
    pieces += [(cut.part.label, _extract(service, cut, content)) for cut in cuts]
    floor = sum(p.size for p in exact) + sum(cut.size for cut in cuts)
    loaded.reserve(floor, int(floor * MERGE_PEAK))
    before = resident_bytes()
    merged = engine.merge(pieces)
    loaded.put(name, merged, max(resident_bytes() - before, floor))
    return merged


def _extract(service: Service, cut: _Cut, content: tuple[str, ...]) -> SembleIndex:
    """Make one cut; the index it is made from may go as soon as it is done."""
    with service.loaded.also(cut.part.name):
        whole = _load(service, cut.part)
        service.loaded.reserve(0, cut.peak)
        return narrow.extracted(whole, engine.content_types(content))
