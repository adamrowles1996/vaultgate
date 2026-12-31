"""Loaded variants and merged indexes, kept least-recently-used within a memory budget.

Each entry's size is the growth in resident memory measured while it was loaded (loads are
serialised so the measurement is its own), floored at its size on disk, because memory freed
by an earlier eviction can be reused without the resident size growing. After a drop,
`malloc_trim(0)` hands freed heap back to the operating system.

A dropped index leaves memory only when the last query reading it has answered. So whoever drops
one to use its memory waits for that (`_vacate`), and only then loads, merges or starts a build.

A query may hold more than the budget while it runs, because the indexes it reads cannot be
dropped under it. Room is made before each load or merge (`reserve`), and once the query has
answered the budget holds again (`settle`), so no overshoot outlives the query that caused it.
"""

from __future__ import annotations

import ctypes
import os
import threading
import time
import weakref
from collections import OrderedDict
from collections.abc import Callable
from dataclasses import dataclass

from semble import SembleIndex

# How long to wait for the queries that still read a dropped index: a search takes well under this.
LEAVE_WAIT_S = 10.0
POLL_S = 0.02

# A loaded variant is named ((key, variant),); a merge ((key, variant, label), ...).
Name = tuple[tuple[str, ...], ...]


def is_variant(name: Name) -> bool:
    """True for a variant's name, False for a merge's."""
    return len(name) == 1 and len(name[0]) == 2  # noqa: PLR2004 - (key, variant)


def resident_bytes() -> int:
    """Return the resident set size of the process."""
    with open("/proc/self/statm", encoding="ascii") as statm:
        return int(statm.read().split()[1]) * os.sysconf("SC_PAGE_SIZE")


def load_trim(library: str = "libc.so.6") -> Callable[[], None]:
    """Return `malloc_trim(0)` from glibc, or a no-op where there is none (musl)."""
    try:
        trim = ctypes.CDLL(library).malloc_trim
    except (OSError, AttributeError):
        return lambda: None
    trim.argtypes = [ctypes.c_size_t]
    trim.restype = ctypes.c_int

    def release() -> None:
        trim(0)

    return release


@dataclass
class _Entry:
    index: SembleIndex
    size: int


class Loaded:
    """The in-memory indexes: one per (key, variant), and merges of several."""

    def __init__(
        self,
        budget: int,
        trim: Callable[[], None],
        room: Callable[[], int | None] = lambda: None,
        leave_wait_s: float = LEAVE_WAIT_S,
    ) -> None:
        """Keep entries while their sizes sum to at most `budget` bytes.

        `room` says how many bytes may be allocated under the deployment's limit, if it has one.
        """
        self.budget = budget
        self.trim = trim
        self._room = room
        self._leave_wait_s = leave_wait_s
        self._entries: OrderedDict[Name, _Entry] = OrderedDict()
        self._leaving: list[weakref.ref[SembleIndex]] = []
        self._lock = threading.Lock()
        # Held by a query while it loads and merges, and by a build while it makes room. One at a
        # time, so each measured growth is its own, and so whoever waits for dropped indexes to
        # leave waits only for queries that have all they need and will finish.
        self.loading = threading.Lock()

    def get(self, name: Name) -> SembleIndex | None:
        """The entry, marked most recently used, or None."""
        with self._lock:
            entry = self._entries.get(name)
            if entry is None:
                return None
            self._entries.move_to_end(name)
            return entry.index

    def put(self, name: Name, index: SembleIndex, size: int, protect: set[Name]) -> None:
        """Insert an entry, then drop the least recently used until the budget holds.

        Nothing in `protect` is dropped. An entry larger than the whole budget stays, alone.
        """
        with self._lock:
            self._entries[name] = _Entry(index, size)
            self._entries.move_to_end(name)
            dropped = self._shed(self.budget, protect | {name})
        if dropped:
            self._vacate()

    def reserve(self, size: int, peak: int, protect: set[Name]) -> None:
        """Make room for an entry of about `size` bytes that takes `peak` while it is made.

        The least recently used go until the budget holds `size` more and the deployment's limit
        `peak` more, a running build's share left alone. Nothing in `protect` is dropped, so the
        peak of a query is what it reads, not that plus everything an earlier query left loaded.
        """
        with self._lock:
            dropped = self._shed(self.budget - size, protect)
        if dropped or self._held():
            self._vacate()
        while (room := self._room()) is not None and room < peak:
            with self._lock:
                dropped = self._shed(self._total() - 1, protect)
            if not dropped:
                return
            self._vacate()

    def unprotected(self, protect: set[Name]) -> int:
        """The bytes `reserve` could free: every entry outside `protect`."""
        with self._lock:
            return sum(entry.size for name, entry in self._entries.items() if name not in protect)

    def release(self) -> None:
        """Drop every entry, so that a build child has the memory; queries load again from disk."""
        with self._lock:
            had_entries = bool(self._entries)
            for name in list(self._entries):
                self._forget(name)
        if had_entries or self._held():
            self._vacate()

    def _vacate(self) -> None:
        """Wait for the queries still reading a dropped index, then give the memory back."""
        deadline = time.monotonic() + self._leave_wait_s
        while self._held() and time.monotonic() < deadline:
            time.sleep(POLL_S)
        self.trim()

    def _held(self) -> bool:
        """True while a query still reads an index that was dropped."""
        with self._lock:
            self._leaving = [index for index in self._leaving if index() is not None]
            return bool(self._leaving)

    def settle(self) -> None:
        """Once a query has answered, drop the least recently used until the budget holds again.

        The most recently used variant stays even when it alone is larger than the budget, so a
        variant larger than the whole budget is still served, alone, without loading it again.
        """
        with self._lock:
            newest = next((n for n in reversed(self._entries) if is_variant(n)), None)
            dropped = self._shed(self.budget, set() if newest is None else {newest})
        if dropped:
            self.trim()

    def _shed(self, limit: int, keep: set[Name]) -> bool:
        """Drop the least recently used entries outside `keep` until the total is within `limit`."""
        dropped = False
        for victim in [n for n in self._entries if n not in keep]:
            if self._total() <= limit:
                break
            if victim in self._entries:
                self._drop(victim)
                dropped = True
        return dropped

    def _total(self) -> int:
        return sum(entry.size for entry in self._entries.values())

    def _drop(self, name: Name) -> None:
        """Drop an entry; dropping a variant drops every merge it is a part of."""
        self._forget(name)
        if is_variant(name):
            for merge in [n for n in self._entries if any(p[:2] == name[0] for p in n)]:
                self._forget(merge)

    def _forget(self, name: Name) -> None:
        """Take an entry out, remembering its index until no query reads it any more."""
        self._leaving.append(weakref.ref(self._entries.pop(name).index))

    def drop_key(self, key: str) -> None:
        """Drop every entry built from a snapshot (it was deleted or evicted from disk)."""
        with self._lock:
            names = [n for n in self._entries if any(part[0] == key for part in n)]
            for name in names:
                self._forget(name)
        if names:
            self.trim()

    def usage(self) -> tuple[int, int]:
        """(loaded variants, estimated bytes of every entry, merges included)."""
        with self._lock:
            return sum(1 for n in self._entries if is_variant(n)), self._total()
