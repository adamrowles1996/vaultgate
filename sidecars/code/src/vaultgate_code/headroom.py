"""How much memory is left under the limit the sidecar runs with, and who gives way first.

systemd and container runtimes cap the sidecar with a cgroup. A merge of several large indexes
needs a multiple of their size while it runs, so `free_bytes` lets a query be refused before it
passes the limit; and a build child volunteers to be the process the kernel kills if the limit is
passed anyway, so that a build which does not fit fails alone.
"""

from __future__ import annotations

import contextlib
import os
from pathlib import Path

CGROUP_ROOT = Path("/sys/fs/cgroup")
PROCESS = Path("/proc/self")
# Kept free of the limit: page tables, thread stacks and what the estimate leaves out.
SPARE_DIVISOR = 20
FIRST_TO_GO = "1000"


def free_bytes(cgroup_root: Path = CGROUP_ROOT, process: Path = PROCESS) -> int | None:
    """Return the bytes the cgroup may still allocate, a twentieth of its limit held back.

    What counts as used is anonymous memory, the sidecar's and its build child's: the page
    cache is given back under pressure. None without a cgroup v2 memory limit to read.
    """
    try:
        lines = (process / "cgroup").read_text(encoding="ascii").splitlines()
        path = next(line for line in lines if line.startswith("0::")).removeprefix("0::/")
        limit = int((cgroup_root / path / "memory.max").read_text(encoding="ascii"))
        stat = (cgroup_root / path / "memory.stat").read_text(encoding="ascii").split()
        used = int(stat[stat.index("anon") + 1])
    except (OSError, StopIteration, ValueError):  # another layout, or `max`: no limit
        return None
    return limit - limit // SPARE_DIVISOR - used


def anonymous_bytes(pid: int, processes: Path = Path("/proc")) -> int:
    """Return the anonymous memory of a process, 0 once it is gone."""
    try:
        fields = (processes / str(pid) / "statm").read_text(encoding="ascii").split()
        return (int(fields[1]) - int(fields[2])) * os.sysconf("SC_PAGE_SIZE")
    except (OSError, IndexError, ValueError):
        return 0


def volunteer(process: Path = PROCESS) -> None:
    """Make this process the one the kernel kills first when the memory limit is passed."""
    with contextlib.suppress(OSError):
        (process / "oom_score_adj").write_text(FIRST_TO_GO, encoding="ascii")
