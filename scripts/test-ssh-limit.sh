#!/usr/bin/env bash
# Checks, on a host with systemd, what an ssh_run call leaves behind (ACT-134):
# at its limit nothing, a root sudo child included, and before it everything as
# it was. A second OpenSSH server is started on a loopback port, with its own
# host key and throwaway accounts: one with full sudo, one that may run only
# `sleep` through sudo, one with none, one whose shell is `sh`, and one of each of
# the first two whose `awk` hangs for a few seconds after an answer, so that the
# sweep outlasts its connection before or after it has begun to end the call.
# scripts/ssh-limit-check.mjs then drives the real connector against it.
# Usage: sudo env "PATH=$PATH" scripts/test-ssh-limit.sh
set -euo pipefail

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
port=${SSH_LIMIT_PORT:-2229}
unit=vaultgate-ssh-limit-check.service
work=$(mktemp -d /run/vaultgate-ssh-limit.XXXXXX)
sudoers=/etc/sudoers.d/vaultgate-ssh-limit-check
accounts=(vg-limit-full vg-limit-one vg-limit-none vg-limit-sh vg-limit-slow1 vg-limit-slow2)

# shellcheck disable=SC2329 # the EXIT trap runs it
cleanup() {
  systemctl stop "$unit" 2>/dev/null || true
  rm -f "$sudoers"
  for account in "${accounts[@]}"; do
    pkill -KILL -u "$account" 2>/dev/null || true
    userdel --force --remove "$account" 2>/dev/null || true
  done
  rm -rf "$work"
}
trap cleanup EXIT

if ! [ -x /usr/sbin/sshd ]; then
  apt-get update -qq
  DEBIAN_FRONTEND=noninteractive apt-get install -y -qq openssh-server >/dev/null
fi

ssh-keygen -q -t ed25519 -N '' -f "$work/host"
ssh-keygen -q -t ed25519 -N '' -f "$work/login"
mkdir "$work/keys"
for account in "${accounts[@]}"; do
  useradd --create-home --shell /bin/bash "$account"
  cp "$work/login.pub" "$work/keys/$account"
done
usermod --shell /bin/sh vg-limit-sh
mkdir "$work/slow"
cat >"$work/slow/awk" <<END
#!/bin/sh
calls=\$((\$(cat "\$HOME/calls") + 1))
echo "\$calls" >"\$HOME/calls"
$(command -v awk) "\$@"
[ "\$calls" != "\$(cat "\$HOME/hangs-after")" ] || sleep 4
END
chmod +x "$work/slow/awk"
for call in 1 2; do
  home=$(getent passwd "vg-limit-slow$call" | cut -d : -f 6)
  echo 0 >"$home/calls"
  echo "$call" >"$home/hangs-after"
  echo "PATH=$work/slow:\$PATH" >"$home/.bashrc"
  chown "vg-limit-slow$call:" "$home/calls"
done
chmod -R a+rX "$work"
chmod 600 "$work/host" "$work/login"

cat >"$sudoers" <<END
vg-limit-full,vg-limit-slow2 ALL=(ALL) NOPASSWD: ALL
vg-limit-one,vg-limit-slow1 ALL=(root) NOPASSWD: $(command -v sleep)
END
chmod 440 "$sudoers"

cat >"$work/config" <<END
Port $port
ListenAddress 127.0.0.1
HostKey $work/host
AuthorizedKeysFile $work/keys/%u
PasswordAuthentication no
UsePAM yes
PidFile none
MaxStartups 100
END
mkdir -p /run/sshd
systemd-run --quiet --unit "$unit" /usr/sbin/sshd -D -e -f "$work/config"
for _ in $(seq 1 50); do
  if (exec 3<>"/dev/tcp/127.0.0.1/$port") 2>/dev/null; then break; fi
  sleep 0.1
done

cd "$root"
node scripts/ssh-limit-check.mjs "$port" "$work/login" "$work/host.pub" \
  vg-limit-full:root vg-limit-one:sleep vg-limit-none vg-limit-sh \
  vg-limit-slow1:slow vg-limit-slow2:slow
