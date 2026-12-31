"""The memory a running build is left, and who waits for whom (PROTOCOL.md; ACT-107)."""

from __future__ import annotations

import threading

import pytest

import childtargets
from conftest import ServiceFactory, put
from test_eviction import SMALL, keys, search
from vaultgate_code.errors import ApiError
from vaultgate_code.service import Service
from vaultgate_code.snapshot import BUILD_BASE, BUILD_PEAK, expected_bytes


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
    assert expected_bytes([snapshot], snapshot.owner, "code") == BUILD_BASE + int(BUILD_PEAK * size)
    assert expected_bytes([snapshot], snapshot.owner, "docs") is None
    assert expected_bytes([snapshot], "another", "code") is None
    assert service.room() == 1 << 30
    service.runner._target = childtargets.sleep_forever
    building = threading.Thread(target=lambda: _abandoned(service, "c"))
    building.start()
    while service.runner.running == 0:
        threading.Event().wait(0.05)
    room = service.room()
    assert room is not None
    assert (1 << 30) - BUILD_BASE - 2 * int(BUILD_PEAK * size) <= room < 1 << 30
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
    service.loaded.loading.acquire()
    building = threading.Thread(target=lambda: put(service, "b", SMALL, variants=[["code"]]))
    building.start()
    while service.runner.growth() == 0:
        threading.Event().wait(0.02)
    threading.Event().wait(0.2)
    assert service.runner.running == 0
    service.loaded.loading.release()
    building.join()
    assert keys(service) == ["a", "b"]
