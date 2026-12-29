import * as fs from "node:fs";
import * as path from "node:path";

/**
 * Set to the Core pid for everything Core spawns. The guard steps aside when it is
 * missing, so commands the user runs directly keep the system behaviour.
 */
export const PROCESS_GUARD_CORE_PID_ENV = "MIRA_GUARD_CORE_PID";

/**
 * `pkill` / `killall` replacement. Agents run as the user, so one wrong pattern can
 * otherwise terminate the user's own applications. Matching is left to the system
 * `pgrep`; only processes that belong to the calling session are signalled:
 * - it, or its closest marked ancestor, carries the caller's MIRA_SESSION_ID, or
 * - it descends from the process Core started for the caller, or
 * - it shares the caller's process group.
 */
const GUARD_SCRIPT = String.raw`#!/bin/sh
# Written by Mira. Limits pkill/killall to processes started by the calling session.
tool=$(/usr/bin/basename "$0")
core=$MIRA_GUARD_CORE_PID
case $core in ''|*[!0-9]*) exec "/usr/bin/$tool" "$@" ;; esac

refuse() {
  echo "$tool: refused by Mira: $1 No process was signalled." >&2
  exit 2
}
is_signal() {
  name=$(echo "$1" | /usr/bin/tr '[:lower:]' '[:upper:]')
  name=$(echo "$name" | /usr/bin/sed 's/^SIG//')
  case $name in
    ''|*[!A-Z0-9]*) return 1 ;;
    *[!0-9]*) ;;
    *) return 0 ;;
  esac
  for known in $(/bin/kill -l); do [ "$known" = "$name" ] && return 0; done
  return 1
}

sig=TERM
quiet=
if [ "$tool" = pkill ]; then
  case $1 in
    -?*) if is_signal "$(echo "$1" | /usr/bin/cut -c2-)"; then sig=$name; shift; fi ;;
  esac
  value= pattern= ended=
  for arg in "$@"; do
    if [ -n "$value" ]; then value=; continue; fi
    if [ -z "$ended" ]; then
      case $arg in
        --) if [ -z "$pattern" ]; then ended=1; continue; fi ;;
        --*) refuse "macOS pkill has no long options ('$arg')." ;;
      esac
      case $arg in
        -?*)
          [ -n "$pattern" ] && refuse "'$arg' comes after the pattern, where macOS treats it as another pattern. Put options first."
          case $arg in *[FGPUgtu]) value=1 ;; esac
          continue ;;
      esac
    fi
    pattern=1
  done
  found=$(/usr/bin/pgrep "$@")
  status=$?
  [ $status -gt 1 ] && exit $status
else
  exact=-x
  while [ $# -gt 0 ]; do
    case $1 in
      -l|-help|-s|-d) exec /usr/bin/killall "$@" ;;
      -m) exact= ;;
      -q) quiet=1 ;;
      -v|-z) ;;
      --) shift; break ;;
      -?*)
        is_signal "$(echo "$1" | /usr/bin/cut -c2-)" || refuse "option '$1' is not supported here. Use kill with the exact PID."
        sig=$name ;;
      *) break ;;
    esac
    shift
  done
  [ $# -eq 0 ] && refuse "no process name given."
  for arg in "$@"; do
    case $arg in -*) refuse "'$arg' comes after the process name. Put options first." ;; esac
  done
  if [ -n "$exact" ]; then
    # Names are literal for killall but regular expressions for pgrep.
    found=$(for arg in "$@"; do
      /usr/bin/pgrep -x -- "$(printf '%s' "$arg" | /usr/bin/sed 's/[][\.*^$+?(){}|]/\\&/g')"
    done)
  else
    found=$(/usr/bin/pgrep -- "$@")
  fi
fi

found=$(echo "$found" | /usr/bin/awk '$1 ~ /^[0-9]+$/ { print $1 }' | /usr/bin/sort -un)
if [ -z "$found" ]; then
  [ "$tool" = killall ] && [ -z "$quiet" ] && echo "No matching processes were found" >&2
  exit 1
fi

sorted=$(/bin/ps -AEww -o pid= -o ppid= -o pgid= -o command= | FOUND=$found SELF=$$ CORE=$core /usr/bin/awk '
  BEGIN { want = ENVIRON["MIRA_SESSION_ID"]; self = ENVIRON["SELF"]; core = ENVIRON["CORE"] }
  {
    parent[$1] = $2; group[$1] = $3
    if (match($0, / MIRA_SESSION_ID=[^ ]*/)) mark[$1] = substr($0, RSTART + 17, RLENGTH - 17)
  }
  function owned(p,   hops) {
    if (group[p] == group[self]) return 1
    for (hops = 0; hops < 100 && p > 1 && p != core; hops++) {
      if (p == root) return 1
      if (p in mark) return want != "" && mark[p] == want
      p = parent[p]
    }
    return 0
  }
  END {
    for (p = self; p > 1 && p != core && hop++ < 100; p = parent[p]) if (parent[p] == core) root = p
    n = split(ENVIRON["FOUND"], pids, /[ \n]+/)
    for (i = 1; i <= n; i++) if (pids[i] in parent) print (owned(pids[i]) ? "own" : "other"), pids[i]
  }')
own=$(echo "$sorted" | /usr/bin/awk '$1 == "own" { print $2 }')
other=$(echo "$sorted" | /usr/bin/awk '$1 == "other" { print $2 }')

if [ -n "$other" ]; then
  echo "$tool: Mira skipped $(echo "$other" | /usr/bin/wc -l | /usr/bin/tr -d ' ') matching process(es) not started by this session:" >&2
  /bin/ps -o pid= -o comm= -p "$(echo "$other" | /usr/bin/head -10 | /usr/bin/paste -sd, -)" >&2
  echo "If you started one of them, stop it with kill and its exact PID." >&2
fi
[ -z "$own" ] && exit 1
/bin/kill "-$sig" $own
`;

/**
 * Puts the guarded commands first on this process's PATH, so every runtime and tool
 * Core starts inherits them. macOS only: its pkill reads a misplaced option as a
 * pattern. Never throws; without the guard commands behave as the system ones.
 */
export function installProcessGuard(
  miraHome: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): void {
  if (platform !== "darwin") return;
  const dir = path.join(miraHome, "run", "guard-bin");
  try {
    fs.mkdirSync(dir, { recursive: true });
    for (const tool of ["pkill", "killall"]) {
      const file = path.join(dir, tool);
      const tmp = `${file}.${process.pid}`;
      fs.writeFileSync(tmp, GUARD_SCRIPT, { mode: 0o755 });
      fs.renameSync(tmp, file);
    }
  } catch (err) {
    console.warn("[process-guard] not installed:", (err as Error).message);
    return;
  }
  const rest = (env.PATH ?? "/usr/bin:/bin:/usr/sbin:/sbin")
    .split(path.delimiter)
    .filter((entry) => entry !== dir);
  env.PATH = [dir, ...rest].join(path.delimiter);
  env[PROCESS_GUARD_CORE_PID_ENV] = String(process.pid);
}
