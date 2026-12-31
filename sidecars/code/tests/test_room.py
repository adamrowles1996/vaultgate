"""The memory a running build is left, and who waits for whom (PROTOCOL.md; ACT-107)."""

from __future__ import annotations

import threading

import pytest

import childtargets
from conftest import ServiceFactory, put
from test_eviction import SMALL, keys, search
from vaultgate_code import indexes
from vaultgate_code.errors import ApiError
from vaultgate_code.service import Service
from vaultgate_code.snapshot import BUILD_BASE, BUILD_PEAK, Snapshot, expected_bytes


def test_a_running_build_keeps_its_share_of_the_memory(make_service: ServiceFactory) -> None:
    """ACT-107: beside a build, a merge that would take what the build needs is refused.

    A build starts small and grows, so what is free when the merge starts is not the merge's.
    """
    service = make_service(free_bytes=lambda: 1 << 30)
    for key in ("a", "b"):
        put(service, key, SMALL, variants=[["code"]])
    snapshot = service.store.get("a")
    assert snapshot is not None
    size = snapshot.variants["code"]["storage_bytes"]
    assert service.room() == 1 << 30
    service.runner._target = childtargets.sleep_forever
    building = threading.Thread(target=lambda: _abandoned(service, "c"))
    building.start()
    while service.runner.running == 0:
        threading.Event().wait(0.05)
    room = service.room()
    assert room is not None
    whole = (1 << 30) - BUILD_BASE - 2 * int(BUILD_PEAK * size)
    assert whole + (1 << 20) < room < 1 << 30  # what the child holds already is not counted twice
    service.free_bytes = lambda: BUILD_BASE // 2
    assert service.room() == 0
    with pytest.raises(ApiError) as caught:
        search(service, "a", "b")
    assert caught.value.code == "search_too_large"
    assert service.loaded.usage()[0] == 0
    assert search(service, "a")["results"]  # one index is never refused
    assert search(service, "b")["results"]
    assert service.loaded.usage()[0] == 1  # but nothing else is kept beside it
    service.runner.stop()
    building.join()
    assert service.room() == BUILD_BASE // 2


def _abandoned(service: Service, key: str) -> None:
    with pytest.raises(ApiError):
        put(service, key, SMALL, variants=[["code"]])


def test_nobody_knows_what_a_first_build_needs(make_service: ServiceFactory) -> None:
    """ACT-107: beside the first build of a repository there is no room for a merge."""
    service = make_service(free_bytes=lambda: 1 << 40)
    service.runner._target = childtargets.sleep_forever
    building = threading.Thread(target=lambda: _abandoned(service, "first"))
    building.start()
    while service.runner.running == 0:
        threading.Event().wait(0.05)
    assert service.room() == 0
    service.runner.stop()
    building.join()
    assert service.room() == 1 << 40


def test_a_build_waits_for_the_query_that_is_loading(make_service: ServiceFactory) -> None:
    """ACT-107: a build's child starts once the query loading its indexes has them, not beside."""
    service = make_service()
    put(service, "a", SMALL, variants=[["code"]])
    building = threading.Thread(target=lambda: put(service, "b", SMALL, variants=[["code"]]))
    with service.loaded.exclusively(set()):
        building.start()
        while service.runner.growth() == 0:
            threading.Event().wait(0.02)
        threading.Event().wait(0.2)
        assert service.runner.running == 0
    building.join()
    assert keys(service) == ["a", "b"]


def test_what_a_build_should_need_comes_from_the_indexes_that_hold_its_content() -> None:
    """ACT-107: a narrower index needs no more than the smallest that holds it; the largest wins."""

    def snapshot(owner: str, **sizes: int) -> Snapshot:
        variants = {name.replace("_", "+"): {"storage_bytes": size} for name, size in sizes.items()}
        return Snapshot("key", owner, "0" * 40, 0, 0, 0, 0, {}, 0, 60, variants)

    mine = [
        snapshot("me", code_docs_config=900, docs=50),
        snapshot("me", code_docs_config=1000),
        snapshot("me"),
        snapshot("you", docs=9000),
    ]

    def expected(size: int) -> int:
        return BUILD_BASE + int(BUILD_PEAK * size)

    assert expected_bytes(mine, "me", ["code", "docs", "config"]) == expected(1000)
    assert expected_bytes(mine, "me", ["docs"]) == expected(1000)
    assert expected_bytes(mine[:1], "me", ["docs"]) == expected(50)
    assert expected_bytes(mine[:1], "me", ["code"]) == expected(900)
    assert expected_bytes(mine, "nobody", ["docs"]) is None
    assert expected_bytes(mine[3:], "you", ["code"]) is None


def test_the_peak_of_a_merge_counts_every_step() -> None:
    """ACT-107: loading each index, cutting a part out of it, and the merge itself."""

    def part(size: int) -> indexes.Part:
        bare = Snapshot("key", "me", "0" * 40, 0, 0, 0, 0, {}, 0, 60)
        return indexes.Part("label", bare, "code", {"storage_bytes": size, "chunks": 1})

    peak = indexes._peak
    assert peak([part(100), part(100)], 0, []) == 200 * indexes.MERGE_PEAK
    unloaded = 200 * indexes.LOADED
    assert peak([part(100), part(100)], 200, []) == unloaded + 200 * indexes.MERGE_PEAK
    small = indexes._Cut(part(1000), 10)  # a small part of a large index: loading it is the peak
    assert peak([], 0, [small]) == 1000 * indexes.LOAD_PEAK
    large = indexes._Cut(part(1000), 900)  # nearly all of it: the merge is
    assert large.peak == int(900 * indexes.CUT_PEAK + 1000 * indexes.CUT_SCAN)
    merged = 900 * indexes.LOADED + 900 * indexes.MERGE_PEAK
    assert peak([], 0, [large]) == merged
    after = part(100), 100 * indexes.LOADED
    assert peak([after[0]], 100, [small]) == after[1] + 1000 * indexes.LOAD_PEAK
    held = 600 * indexes.LOADED  # the second index is loaded beside the first cut
    two = [indexes._Cut(part(1000), 600), indexes._Cut(part(1000), 1)]
    assert peak([], 0, two) == max(
        held + 1000 * indexes.LOAD_PEAK, held + indexes.LOADED + 601 * indexes.MERGE_PEAK
    )


def test_a_merge_waits_for_a_dropped_index_before_it_is_refused(
    make_service: ServiceFactory,
) -> None:
    """ACT-107: what another query is about to give back counts as free."""
    service = make_service()
    for key in ("a", "b", "c"):
        put(service, key, SMALL, variants=[["code"]])
    search(service, "c")
    reading = [service.loaded.get((("c", "code"),))]
    service.free_bytes = lambda: 0 if reading else 1 << 30
    service.loaded.drop_key("c")
    answering = threading.Timer(0.3, reading.clear)
    answering.start()
    assert search(service, "a", "b")["results"]
    answering.join()
