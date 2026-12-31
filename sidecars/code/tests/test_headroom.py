"""The memory left under the cgroup's limit, and the first process to go (ACT-107)."""

from __future__ import annotations

import os
from pathlib import Path

import pytest

from vaultgate_code import headroom

UNIT = "system.slice/vaultgate-code.service"
STAT = "anon 1000\nfile 5000\nkernel 7\n"


def layout(root: Path, cgroup: str, limit: str | None, stat: str = STAT) -> tuple[Path, Path]:
    """A cgroup v2 tree holding the unit's group and the /proc directory that names it."""
    group = root / "cgroup" / UNIT
    group.mkdir(parents=True)
    if limit is not None:
        (group / "memory.max").write_text(limit)
    (group / "memory.stat").write_text(stat)
    process = root / "proc"
    process.mkdir()
    (process / "cgroup").write_text(cgroup)
    return root / "cgroup", process


def test_free_memory_is_the_limit_less_a_spare_and_what_is_anonymous(tmp_path: Path) -> None:
    """ACT-107: a twentieth of the limit is held back; the page cache does not count as used."""
    root, process = layout(tmp_path, f"1:name=x:/\n0::/{UNIT}\n", "100000\n")
    assert headroom.free_bytes(root, process) == 100_000 - 5_000 - 1_000


@pytest.mark.parametrize(
    ("cgroup", "limit", "stat"),
    [
        (f"0::/{UNIT}\n", "max\n", STAT),  # no limit
        (f"0::/{UNIT}\n", None, STAT),  # the root group has no memory.max
        (f"4:memory:/{UNIT}\n", "100000\n", STAT),  # cgroup v1
        (f"0::/{UNIT}\n", "100000\n", "file 5000\n"),
    ],
)
def test_no_limit_to_read_is_none(
    tmp_path: Path, cgroup: str, limit: str | None, stat: str
) -> None:
    """ACT-107: without a cgroup v2 memory limit nothing is refused for want of memory."""
    assert headroom.free_bytes(*layout(tmp_path, cgroup, limit, stat)) is None


def test_a_volunteer_is_the_first_process_killed(tmp_path: Path) -> None:
    """ACT-107: the score is the highest there is; a system without one is left alone."""
    headroom.volunteer(tmp_path)
    assert (tmp_path / "oom_score_adj").read_text() == "1000"
    headroom.volunteer(tmp_path / "absent")


def test_the_anonymous_memory_of_a_process(tmp_path: Path) -> None:
    """ACT-107: what is resident less what is shared; a process that is gone holds nothing."""
    page = os.sysconf("SC_PAGE_SIZE")
    (tmp_path / "7").mkdir()
    (tmp_path / "7" / "statm").write_text("900 300 100 1 0 200 0\n")
    assert headroom.anonymous_bytes(7, tmp_path) == 200 * page
    assert headroom.anonymous_bytes(8, tmp_path) == 0
    (tmp_path / "7" / "statm").write_text("")
    assert headroom.anonymous_bytes(7, tmp_path) == 0
    assert headroom.anonymous_bytes(os.getpid()) > 1 << 20
