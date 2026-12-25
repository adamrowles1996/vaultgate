// cspell:ignore dropbear hidepid logind pgid setsid
/**
 * What the server runs when a call passes its limit (ACT-134): a fixed POSIX
 * shell script that ends every process the call started and says whether any
 * is left. It holds nothing of the caller's. It is written to the standard
 * input of `/bin/sh`, so the login shell of the account parses one plain
 * command and never the script.
 *
 * How it knows the call's processes. OpenSSH runs every channel of one
 * connection under one process of its own, and a call has a connection to
 * itself, so everything under the script's parent, bar the script, is the
 * call's. A process whose parent has gone is found by what it keeps: the
 * session (`setsid`) of a process already found, the systemd scope of the
 * login or, on a server without one, the connection's own `SSH_CONNECTION`
 * value in its environment.
 *
 * How it ends them. It stops them all first, looking again until nothing new
 * appears, so that no shell goes on to its next step when the one it was
 * waiting for dies. Then it kills them. A process the account may not signal
 * is tried again through `sudo -n`; if one is still left, `loginctl` is asked
 * to kill the login session, which logind lets every user do to their own and
 * which reaches root's processes without any sudo rule.
 */
export const SWEEP_COMMAND = 'exec /bin/sh -s';

/**
Printed when nothing of the call is left.
*/
export const SWEEP_CLEAN = 'vaultgate: nothing left';

/**
Printed just before the script ends its own login session, and so itself.
*/
export const SWEEP_SESSION = 'vaultgate: ending the login session';

const LOOK = `
# One line per live process: pid, parent, session, start time.
processes() {
  if [ -r /proc/self/stat ]; then
    for entry in /proc/[0-9]*; do
      { read -r line; } 2>/dev/null <"$entry/stat" || continue
      set -- \${line##*) }
      case $1 in Z | X) continue ;; esac
      echo "\${entry##*/} $2 $4 \${20}"
    done
  else
    ps -A -o pid= -o ppid= -o pgid= -o stat= | awk '$4 !~ /^Z/ { print $1, $2, $3, 0 }'
  fi
}

# The processes that carry the scope of this login, or else the variable of this connection.
marked() {
  if [ -n "$login" ]; then
    grep -lxFs "$scope" /proc/[0-9]*/cgroup
  elif [ -n "\${SSH_CONNECTION:-}" ]; then
    grep -lFs "SSH_CONNECTION=$SSH_CONNECTION" /proc/[0-9]*/environ
  fi | cut -d / -f 3 | paste -s -d ' ' -
}

# False where the account is shown its own processes only (hidepid).
sees_all() {
  [ ! -r /proc/self/stat ] || [ -r /proc/1/stat ]
}
`;

const FIND = `
# Sets pids to the live processes of the call and remembers their sessions.
find_call() {
  marks=$(marked)
  answer=$(processes | awk -v self="$$" -v server="$server" \\
    -v marks="$marks" -v known="$sessions" '
    { parent[$1] = $2; session[$1] = $3; born[$1] = $4 }
    END {
      # A list without this script in it is not the list of processes.
      if (!(self in parent)) exit
      # Never the script, what it runs itself, or anything above it.
      own[0] = 1
      for (p = self; (p in parent) && !(p in spared); p = parent[p]) {
        spared[p] = 1
        own[session[p]] = 1
      }
      helper[self] = 1
      do {
        grown = 0
        for (p in parent) if (!(p in spared) && (parent[p] in helper)) {
          spared[p] = helper[p] = grown = 1
        }
      } while (grown)
      # A mark older than the connection belongs to an earlier one.
      n = split(marks, item, " ")
      for (i = 1; i <= n; i++)
        if (server == "" || born[item[i]] >= born[server]) mark[item[i]] = 1
      n = split(known, item, " ")
      for (i = 1; i <= n; i++) theirs[item[i]] = 1
      do {
        grown = 0
        for (p in parent) if (!(p in spared) && !(p in found)) {
          if (!(p in mark) && parent[p] != server && !(parent[p] in found) &&
            !(session[p] in theirs)) continue
          found[p] = grown = 1
          pids = p " " pids
          if (!(session[p] in own)) theirs[session[p]] = 1
        }
      } while (grown)
      for (s in theirs) sessions = sessions " " s
      print pids "/" sessions
    }')
  if [ -z "$answer" ]; then
    echo 'vaultgate: left running: unknown, the process list could not be read'
    exit 1
  fi
  pids=\${answer%%/*}
  sessions=\${answer#*/}
}
`;

const END = `
# send <signal> <pid>...: as this account, then through sudo for those it may not signal.
send() {
  signal=$1
  shift
  refused=
  for pid in "$@"; do
    kill -s "$signal" "$pid" 2>/dev/null && continue
    [ -d "/proc/$pid" ] || ps -p "$pid" >/dev/null 2>&1 || continue
    refused="$refused $pid"
  done
  [ -z "$refused" ] || sudo -n kill -s "$signal" $refused >/dev/null 2>&1 </dev/null
}

# Looks until nothing is left, for about a second: a killed process takes a moment to go.
settle() {
  for _ in 1 2 3 4 5; do
    find_call
    [ -n "$pids" ] || return 0
    sleep 0.2 2>/dev/null || sleep 1
  done
  return 1
}

# Stops everything, looking again for what started meanwhile, then kills it.
sweep() {
  seen=' '
  for _ in 1 2 3 4 5 6 7 8 9 10; do
    find_call
    fresh=
    for pid in $pids; do
      case $seen in *" $pid "*) ;; *) fresh="$fresh $pid" ;; esac
    done
    [ -n "$fresh" ] || break
    seen="$seen$fresh "
    send STOP $fresh
  done
  send KILL $pids
}
`;

const MAIN = `
# True when this connection opened the login session: a server started by hand inside somebody
# else's session shares theirs, which is not the call's to end.
owns_login() {
  [ -n "$login" ] && [ "$login" = "\${XDG_SESSION_ID:-}" ] || return 1
  { read -r line; } 2>/dev/null <"/proc/$PPID/stat" || return 0
  set -- \${line##*) }
  leader=$(loginctl show-session "$login" --property=Leader 2>/dev/null)
  [ "$leader" = "Leader=$PPID" ] || [ "$leader" = "Leader=$2" ]
}

main() {
  # Only a server known to give each connection a process of its own is walked from there.
  name=$(cat "/proc/$PPID/comm" 2>/dev/null || ps -o comm= -p "$PPID" 2>/dev/null)
  case $name in *sshd* | *dropbear*) server=$PPID ;; *) server= ;; esac

  scope=$(grep -Es '/session-[^/]+[.]scope$' "/proc/$$/cgroup" | head -n 1)
  login=\${scope##*/session-}
  login=\${login%.scope}
  owns_login || login=

  sessions=
  sweep
  if settle && sees_all; then
    echo '${SWEEP_CLEAN}'
    return
  fi
  if [ -n "$login" ]; then
    echo '${SWEEP_SESSION}'
    loginctl --no-ask-password kill-session "$login" --signal=KILL >/dev/null 2>&1
    settle
  fi
  echo "vaultgate: left running: \${pids:-unknown, other processes are hidden from this account}"
}
main
`;

export const SWEEP_SCRIPT = [LOOK, FIND, END, MAIN].join('');
