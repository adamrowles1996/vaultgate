// cspell:ignore dropbear hidepid logind lstart nohup pgid setsid
/**
 * What the server runs when a call passes its limit (ACT-134): a fixed POSIX
 * shell script that ends every process the call started and says whether any
 * is left. It holds nothing of the caller's. It is written to the standard
 * input of `/bin/sh`, so the login shell of the account parses one plain
 * command and never the script.
 *
 * How it knows the call's processes. OpenSSH runs every channel of one
 * connection under one process of its own, and a call has a connection to
 * itself, so everything under that process, bar the script and what is above
 * it, is the call's. A process whose parent has gone is found by what it
 * keeps: the session (`setsid`) of a process already found, the systemd scope
 * of the login or, on a server without one, the connection's own
 * `SSH_CONNECTION` value in its environment.
 *
 * How it ends them. It kills parents before children, in one pass, so a shell
 * is dead before the step it was waiting for is, and never goes on to the
 * next. It never stops a process first: a script that was cut short between
 * the two would leave that process frozen with its locks held. A process the
 * account may not signal is killed through `sudo -n`; if one is still left,
 * `loginctl` is asked to kill the login session, which logind lets every user
 * do to their own and which reaches root's processes without any sudo rule.
 *
 * It outlives its connection: nothing it does needs the other end, and it
 * ignores the signals that losing it brings.
 */
export const SWEEP_COMMAND = 'exec /bin/sh -s';

/**
Printed first, so a server that ran something else instead can be told apart from a slow one.
*/
export const SWEEP_STARTED = 'vaultgate: ending the call';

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
    listed -A
  fi
}

# The same lines from ps, with the name at the end, for the processes its options choose. The start
# time is written as one number, year first, so that a later one is larger.
listed() {
  LC_ALL=C ps "$@" -o pid= -o ppid= -o pgid= -o stat= -o lstart= -o comm= | awk '$4 !~ /^Z/ {
    split($8, clock, ":")
    month = (index("JanFebMarAprMayJunJulAugSepOctNovDec", $6) + 2) / 3
    print $1, $2, $3, sprintf("%04d%02d%02d%02d%02d%02d", $9, month, $7, clock[1], clock[2], clock[3]), $10
  }'
}

# The parent, start time and name of one process.
about() {
  if [ -r /proc/self/stat ]; then
    { read -r line; } 2>/dev/null <"/proc/$1/stat" || return
    name=\${line#*(}
    set -- \${line##*) }
    echo "$2 \${20} \${name%)*}"
  else
    set -- $(listed -p "$1")
    echo "\${2:-} \${4:-} \${5:-}"
  fi
}

# Sets server to the process of this connection, the nearest sshd or dropbear above the script:
# both give each connection one of its own. A login shell may stand between them.
find_server() {
  server=
  since=0
  above=
  pid=$$
  while [ "\${pid:-0}" -gt 1 ]; do
    set -- $(about "$pid")
    case \${3:-} in
      *sshd* | *dropbear*)
        server=$pid
        since=$2
        above=$1
        return
        ;;
    esac
    pid=\${1:-}
  done
}

# The processes that carry the scope of this login, or else the variable of this connection.
marked() {
  if [ -n "$login" ]; then
    grep -lxFs "$scope" /proc/[0-9]*/cgroup | cut -d / -f 3
  elif [ -z "\${SSH_CONNECTION:-}" ]; then
    :
  elif [ -r /proc/self/stat ]; then
    grep -lFs "SSH_CONNECTION=$SSH_CONNECTION" /proc/[0-9]*/environ | cut -d / -f 3
  else
    ps -A -e -ww -o pid= -o command= 2>/dev/null | grep -F "SSH_CONNECTION=$SSH_CONNECTION" |
      awk '{ print $1 }'
  fi | paste -s -d ' ' -
}

# False where the account is shown its own processes only (hidepid).
sees_all() {
  [ ! -r /proc/self/stat ] || [ -r /proc/1/stat ]
}
`;

const FIND = `
# Sets pids to the live processes of the call, parents first, and remembers their sessions.
find_call() {
  marks=$(marked)
  answer=$(processes | awk -v self="$$" -v server="$server" -v since="$since" \\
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
      # The connection may have gone since, and its number been given to another process.
      if (server != "" && (!(server in parent) || born[server] != since)) server = "gone"
      # A mark older than the connection belongs to an earlier one.
      n = split(marks, item, " ")
      for (i = 1; i <= n; i++) if (born[item[i]] >= since) mark[item[i]] = 1
      n = split(known, item, " ")
      for (i = 1; i <= n; i++) theirs[item[i]] = 1
      do {
        grown = 0
        for (p in parent) if (!(p in spared) && !(p in found)) {
          if (!(p in mark) && parent[p] != server && !(parent[p] in found) &&
            !(session[p] in theirs)) continue
          found[p] = grown = 1
          if (!(session[p] in own)) theirs[session[p]] = 1
        }
      } while (grown)
      do {
        grown = 0
        for (p in found) if (!(p in placed) && (!(parent[p] in found) || (parent[p] in placed))) {
          placed[p] = grown = 1
          pids = pids " " p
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
# end <pid>...: kills them in the order given, through sudo when this account may not signal one.
end() {
  foreign=
  for pid in "$@"; do
    kill -0 "$pid" 2>/dev/null && continue
    if [ -d "/proc/$pid" ] || ps -p "$pid" >/dev/null 2>&1; then foreign=yes; fi
  done
  [ -n "$foreign" ] && sudo -n kill -s KILL "$@" >/dev/null 2>&1 </dev/null && return
  for pid in "$@"; do kill -s KILL "$pid" 2>/dev/null; done
}

# Ends the call, looking again for what started meanwhile. A killed process takes a moment to go,
# so it is false only when the same ones are still there after about a second.
sweep() {
  idle=0
  rounds=0
  while [ "$idle" -lt 5 ] && [ "$rounds" -lt 30 ]; do
    rounds=$((rounds + 1))
    find_call
    [ -n "$pids" ] || return 0
    fresh=
    for pid in $pids; do
      case $seen in *" $pid "*) ;; *) fresh="$fresh $pid" ;; esac
    done
    if [ -n "$fresh" ]; then
      seen="$seen$fresh "
      end $fresh
    else
      idle=$((idle + 1))
      sleep 0.2 2>/dev/null || sleep 1
    fi
  done
  return 1
}
`;

const MAIN = `
# True when this connection opened the login session: a server started by hand inside somebody
# else's session shares theirs, which is not the call's to end.
owns_login() {
  [ -n "$login" ] && [ "$login" = "\${XDG_SESSION_ID:-}" ] || return 1
  if [ -z "$server" ]; then
    ! sees_all
    return
  fi
  leader=$(loginctl show-session "$login" --property=Leader 2>/dev/null)
  [ "$leader" = "Leader=$server" ] || [ "$leader" = "Leader=$above" ]
}

main() {
  trap '' HUP PIPE
  echo '${SWEEP_STARTED}'
  find_server
  scope=$(grep -Es '/session-[^/]+[.]scope$' "/proc/$$/cgroup" | head -n 1)
  login=\${scope##*/session-}
  login=\${login%.scope}
  owns_login || login=
  if [ -z "$server$login" ] && [ -z "$(marked)" ]; then
    echo 'vaultgate: left running: unknown, the process of this connection could not be found'
    return
  fi

  sessions=
  seen=' '
  if sweep && sees_all; then
    echo '${SWEEP_CLEAN}'
    return
  fi
  if [ -n "$login" ]; then
    echo '${SWEEP_SESSION}'
    loginctl --no-ask-password kill-session "$login" --signal=KILL >/dev/null 2>&1
    sweep
  fi
  echo "vaultgate: left running:\${pids:- unknown, other processes are hidden from this account}"
}
main
`;

export const SWEEP_SCRIPT = [LOOK, FIND, END, MAIN].join('');
