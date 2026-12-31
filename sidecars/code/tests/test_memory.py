"""The memory budget's bookkeeping (PROTOCOL.md, storage and memory; ACT-107)."""

from __future__ import annotations

import threading
from typing import Any, cast

from semble import SembleIndex

from vaultgate_code.memory import Loaded, Name, is_variant, load_trim, resident_bytes


def index(label: str) -> SembleIndex:
    """A stand-in for a loaded index: the bookkeeping never looks inside one."""
    return cast("SembleIndex", Fake(label))


class Fake:
    """An object standing for an index."""

    def __init__(self, label: str) -> None:
        """Name it."""
        self.label = label


def label(found: SembleIndex | None) -> str | None:
    """The label of a fake index, or None."""
    return None if found is None else cast("Fake", found).label


A: Name = (("a", "code"),)
B: Name = (("b", "code"),)
MERGE: Name = (("a", "code", "alpha"), ("b", "code", "beta"))


def test_resident_memory_is_measured() -> None:
    """ACT-107: the estimate of a load is the growth of this process's resident set."""
    assert resident_bytes() > 1 << 20
    assert is_variant(A)
    assert not is_variant(MERGE)


def test_malloc_trim_or_nothing() -> None:
    """ACT-107: malloc_trim(0) from glibc; a C library without it gives a no-op."""
    trims: list[Any] = [load_trim(), load_trim("libm.so.6"), load_trim("absent-library.so.404")]
    for trim in trims:
        trim()


def test_a_merge_can_be_the_one_dropped() -> None:
    """ACT-107: a merge is dropped on its own when it is the least recently used entry."""
    trims: list[int] = []
    loaded = Loaded(budget=30, trim=lambda: trims.append(1))
    loaded.put(A, index("a"), 10, set())
    loaded.put(B, index("b"), 10, set())
    loaded.put(MERGE, index("merged"), 10, {A, B})
    assert (loaded.usage(), trims) == ((2, 30), [])
    assert (label(loaded.get(A)), label(loaded.get(B))) == ("a", "b")
    loaded.put((("c", "code"),), index("c"), 10, set())
    assert loaded.get(MERGE) is None
    assert loaded.usage() == (3, 30)
    assert trims == [1]


def test_dropping_a_variant_drops_its_merges() -> None:
    """ACT-107: a merge never outlives one of its parts."""
    loaded = Loaded(budget=25, trim=lambda: None)
    loaded.put(A, index("a"), 10, set())
    loaded.put(B, index("b"), 10, set())
    loaded.put(MERGE, index("merged"), 5, {A, B})
    loaded.get(B)
    loaded.get(MERGE)
    loaded.put((("c", "code"),), index("c"), 10, set())
    assert loaded.get(A) is None
    assert loaded.get(MERGE) is None
    assert label(loaded.get(B)) == "b"


def test_dropping_a_key_with_nothing_loaded_trims_nothing() -> None:
    """ACT-107: malloc_trim runs only after something was actually dropped."""
    trims: list[int] = []
    loaded = Loaded(budget=100, trim=lambda: trims.append(1))
    loaded.drop_key("absent")
    loaded.put(A, index("a"), 10, set())
    loaded.drop_key("a")
    assert (loaded.usage(), trims) == ((0, 0), [1])


def test_reserving_makes_room_before_a_load() -> None:
    """ACT-107: room for a load is made first, from what the query does not read."""
    trims: list[int] = []
    loaded = Loaded(budget=30, trim=lambda: trims.append(1))
    loaded.put(A, index("a"), 10, set())
    loaded.put(B, index("b"), 10, set())
    loaded.reserve(5, 5, set())  # 25 of 30: it fits, nothing goes
    assert (loaded.usage(), trims) == ((2, 20), [])
    loaded.reserve(15, 15, {A})  # 35 of 30: b goes, a is read by the query
    assert (label(loaded.get(A)), loaded.get(B), trims) == ("a", None, [1])
    loaded.reserve(100, 100, {A})  # nothing but what the query reads is left to drop
    assert (loaded.usage(), trims) == ((1, 10), [1])


def test_settling_restores_the_budget_after_a_query() -> None:
    """ACT-107: once a query has answered, what it held beyond the budget is dropped."""
    trims: list[int] = []
    loaded = Loaded(budget=15, trim=lambda: trims.append(1))
    loaded.settle()  # nothing loaded: nothing to do
    loaded.put(A, index("a"), 10, {A, B})
    loaded.put(B, index("b"), 10, {A, B})
    loaded.put(MERGE, index("merged"), 5, {A, B})
    assert (loaded.usage(), trims) == ((2, 25), [])
    loaded.settle()  # a goes, and the merge with it; b, the newest variant, fits
    assert (label(loaded.get(B)), loaded.get(A), loaded.get(MERGE)) == ("b", None, None)
    assert (loaded.usage(), trims) == ((1, 10), [1])
    loaded.settle()  # within the budget: nothing goes
    assert trims == [1]


def test_settling_keeps_the_newest_variant_larger_than_the_budget() -> None:
    """ACT-107: a variant larger than the whole budget stays, alone, for the next query."""
    loaded = Loaded(budget=5, trim=lambda: None)
    loaded.put(A, index("a"), 10, {A, B})
    loaded.put(B, index("b"), 10, {A, B})
    loaded.put(MERGE, index("merged"), 5, {A, B})
    loaded.settle()
    assert (label(loaded.get(B)), loaded.usage()) == ("b", (1, 10))


def test_release_drops_everything_and_trims_only_then() -> None:
    """ACT-107: a build gets the memory of every loaded index; nothing loaded, nothing to trim."""
    trims: list[int] = []
    loaded = Loaded(budget=30, trim=lambda: trims.append(1))
    loaded.release()
    assert trims == []
    loaded.put(A, index("a"), 10, set())
    loaded.put(B, index("b"), 10, set())
    loaded.release()
    assert (loaded.usage(), trims) == ((0, 0), [1])


def test_reserving_leaves_the_limit_its_room() -> None:
    """ACT-107: within the budget, indexes still go while the deployment's limit has no room."""
    loaded = Loaded(budget=100, trim=lambda: None, room=lambda: 50 - loaded.usage()[1])
    loaded.put(A, index("a"), 10, set())
    loaded.put(B, index("b"), 10, set())
    loaded.reserve(5, 30, set())  # 30 free: it fits
    assert loaded.usage()[0] == 2
    assert loaded.unprotected({A}) == 10
    loaded.reserve(5, 35, set())  # a, the least recently used, is enough
    assert (loaded.get(A), label(loaded.get(B))) == (None, "b")
    loaded.reserve(5, 1000, {B})  # what the query reads stays, whatever the room
    assert label(loaded.get(B)) == "b"


def test_a_dropped_index_is_gone_before_its_memory_is_used() -> None:
    """ACT-107: whoever drops an index waits until the last query reading it has answered."""
    trims: list[int] = []
    loaded = Loaded(budget=30, trim=lambda: trims.append(1))
    loaded.put(A, index("a"), 10, set())
    reading = [loaded.get(A)]
    release = threading.Thread(target=loaded.release)
    release.start()
    release.join(0.2)
    assert (release.is_alive(), trims, loaded.usage()) == (True, [], (0, 0))
    reading.clear()
    release.join(10)
    assert (release.is_alive(), trims) == (False, [1])


def test_an_index_dropped_earlier_is_waited_for_too() -> None:
    """ACT-107: what settling dropped may still be read when a build or a load wants its room."""
    for wants_room in (Loaded.release, lambda loaded: loaded.reserve(1, 1, set())):
        loaded = Loaded(budget=5, trim=lambda: None)
        loaded.put(A, index("a"), 10, set())
        reading = [loaded.get(A)]
        loaded.drop_key("a")
        assert loaded.usage() == (0, 0)
        waiting = threading.Thread(target=wants_room, args=(loaded,))
        waiting.start()
        waiting.join(0.2)
        assert waiting.is_alive()
        reading.clear()
        waiting.join(10)
        assert not waiting.is_alive()


def test_a_query_that_never_ends_holds_nobody_up_for_long() -> None:
    """ACT-107: the wait for a dropped index has an end."""
    loaded = Loaded(budget=30, trim=lambda: None, leave_wait_s=0.05)
    loaded.put(A, index("a"), 10, set())
    reading = loaded.get(A)
    loaded.release()
    assert label(reading) == "a"
