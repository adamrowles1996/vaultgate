#!/usr/bin/env bash
# Checks, on a host with systemd and cgroup v2, that a build child which runs
# out of memory does not take the code sidecar with it (ACT-107). The shipped
# unit runs with its own sandbox and OOMPolicy, but with a small MemoryMax and a
# stand-in for the sidecar: a parent that holds more memory than its child, and
# a child that volunteers as the sidecar's does and then allocates until the
# kernel kills it. The same unit with OOMPolicy=stop is the control: it must end
# in oom-kill, or the check would prove nothing.
# Usage: sudo scripts/test-code-oom-policy.sh
# cspell:ignore nogroup pathlib
set -euo pipefail

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
unit=vaultgate-code-oom-check.service
unit_file=/run/systemd/system/$unit
work=$(mktemp -d /var/lib/vaultgate-code-oom-check.XXXXXX)

# shellcheck disable=SC2329 # the EXIT trap runs it
cleanup() {
  systemctl stop "$unit" 2>/dev/null || true
  systemctl reset-failed "$unit" 2>/dev/null || true
  rm -rf "$work" "$unit_file" "$unit_file.d"
  systemctl daemon-reload
}
trap cleanup EXIT

mkdir "$work/app"
cp -R "$root/sidecars/code/src/vaultgate_code" "$work/app/"
cat >"$work/app/oom_check.py" <<'END'
import multiprocessing
import signal
import sys
import time
from pathlib import Path

from vaultgate_code import headroom

MIB = 1 << 20
LIMIT = 256 * MIB


def allocate() -> None:
    headroom.volunteer()
    score = Path("/proc/self/oom_score_adj").read_text().strip()
    print(f"child: oom_score_adj {score}", flush=True)
    held = []
    while len(held) < 2 * LIMIT // MIB:
        held.append(b"x" * MIB)


def main() -> int:
    held = b"x" * (150 * MIB)
    free = headroom.free_bytes()
    print(f"parent: holds {len(held)}, free {free}", flush=True)
    if free is None or not 0 < free < LIMIT - len(held):
        return 2
    child = multiprocessing.get_context("spawn").Process(target=allocate)
    child.start()
    child.join()
    print(f"parent: child ended with {child.exitcode}", flush=True)
    time.sleep(5)  # systemd acts on the kill within this, if it is going to
    return 0 if child.exitcode == -signal.SIGKILL else 3


if __name__ == "__main__":
    sys.exit(main())
END
chmod -R a+rX "$work"

# run_unit <extra setting>: runs the shipped unit with the stand-in and prints how it ended.
run_unit() {
  mkdir -p "$unit_file.d"
  cp "$root/deploy/systemd/vaultgate-code.service" "$unit_file"
  cat >"$unit_file.d/check.conf" <<END
[Service]
User=nobody
Group=nogroup
EnvironmentFile=
Environment=PYTHONPATH=$work/app
WorkingDirectory=$work/app
RuntimeDirectory=
StateDirectory=
ExecStart=
ExecStart=/usr/bin/python3 -m oom_check
Restart=no
RemainAfterExit=yes
MemoryMax=256M
MemorySwapMax=0
$1
END
  systemctl daemon-reload
  systemctl reset-failed "$unit" 2>/dev/null || true
  local started
  started=$(date +%s)
  systemctl start "$unit"
  for _ in $(seq 1 60); do
    case "$(systemctl show --property SubState --value "$unit")" in
      exited | failed) break ;;
    esac
    sleep 1
  done
  printf '%s %s\n' "$(systemctl show --property SubState --value "$unit")" \
    "$(systemctl show --property Result --value "$unit")"
  journalctl --unit "$unit" --since "@$started" --output cat --no-pager >&2
  systemctl stop "$unit"
}

failures=0
expect() {
  if [ "$2" = "$3" ]; then
    printf 'ok   %s\n' "$1"
  else
    printf "FAIL %s: expected '%s', got '%s'\n" "$1" "$3" "$2" >&2
    failures=$((failures + 1))
  fi
}

expect "control: OOMPolicy=stop stops the unit" "$(run_unit OOMPolicy=stop)" "failed oom-kill"
expect "the shipped unit outlives its child" "$(run_unit '')" "exited success"
exit "$((failures > 0))"
