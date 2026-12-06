#!/usr/bin/env bash
# One headless teammate of the headless-teammates mod. The mod starts `run` as
# a background command of the lead, so Claude Code keeps the teammate as a
# background task: the desktop app lists it, shows what it prints, and can stop
# it. `run` prints one line for each step of the teammate.
#
#   prepare <cwd> <lead pid> <command> [argument...]   prints a new folder
#   run <folder>                                       runs the command
#   discard <folder>                                   removes the folder
#
# `prepare` reads the first lines of the teammate's stdin from its own stdin.
# The folder holds:
#   inbox     the teammate's stdin: team-feed.sh feeds it to the command, and
#             the mod appends a line for each message
#   stream    every line that the command prints, for the mod to follow. The
#             last line is {"type":"lab_end","status":...}, with the command's
#             exit code, or "stopped" when the task was stopped
#   command, cwd, lead   what `run` starts, where, and for which lead
# The folders hold commands to run, so they are in the user's own temporary
# folder where there is one, and never in a folder that someone else made.
tmp=${TMPDIR:-/tmp}
base="${tmp%/}/claude-lab-$(id -u)"
lab=$(cd "$(dirname "$0")" && pwd)

# One line for each step: what the teammate says, each tool call, the start of
# each tool result, and the end of each turn. A line that is no JSON object is
# printed as it is.
steps='
def short(n): tostring | gsub("\\s+"; " ") | if length > n then .[0:n] + "..." else . end;
def stamp: now | strflocaltime("%H:%M:%S");
. as $line | (try fromjson catch null) as $e
| if ($e | type) != "object" then $line
  elif $e.type == "assistant" then $e.message.content[]?
    | if .type == "text" then "\(stamp) \(.text)"
      elif .type == "tool_use" then "\(stamp) > \(.name) \(.input | (.command // .file_path // .pattern // .description // tojson) | short(300))"
      else empty end
  elif $e.type == "user" and $e.isReplay == true then "\(stamp) message: \($e.message.content | if type == "array" then map(.text // "") | join(" ") else . end | short(300))"
  elif $e.type == "user" and ($e.message.content | type) == "array" then $e.message.content[]
    | select(.type == "tool_result")
    | "\(stamp) < \(if .is_error then "error: " else "" end)\(.content | if type == "array" then map(.text // "") | join(" ") else . end | short(200))"
  elif $e.type == "result" then "\(stamp) turn ended: \($e.subtype), \($e.num_turns) turns, \(($e.duration_ms // 0) / 1000 | floor) s"
  else empty end'

prepare() {
  local cwd=$1 lead=$2 folder
  shift 2
  umask 077
  mkdir -p "$base" || return 1
  if [ ! -O "$base" ] || [ -L "$base" ]; then
    echo "team-headless.sh: $base is not a folder of this user" >&2
    return 1
  fi
  # A lead that was killed never discards its folders. A folder with a pipe is
  # one whose command still runs, however old it is.
  find "$base" -maxdepth 1 -name 'headless.*' -mtime +1 2>/dev/null |
    while IFS= read -r old; do [ -p "$old/pipe" ] || rm -rf "$old"; done
  folder=$(mktemp -d "$base/headless.XXXXXX") || return 1
  cat >"$folder/inbox" || return 1
  : >"$folder/stream"
  printf '%s' "$cwd" >"$folder/cwd"
  printf '%s' "$lead" >"$folder/lead"
  printf '%s\0' "$@" >"$folder/command"
  echo "$folder"
}

run() {
  folder=$1
  status=0
  group=''
  viewer=''
  command=()
  # From here on, every end writes the last line of the stream.
  trap finish EXIT
  trap 'status=stopped; exit 143' TERM INT HUP
  command -v jq >/dev/null || { echo 'team-headless.sh: jq is not installed' >&2; exit 127; }
  while IFS= read -r -d '' word; do command+=("$word"); done <"$folder/command"
  cd "$(cat "$folder/cwd")" || exit 1

  mkfifo "$folder/pipe" || exit 1
  /usr/bin/tee -a "$folder/stream" <"$folder/pipe" | jq -R -r --unbuffered "$steps" &
  viewer=$!
  # With job control, the command gets a process group of its own. The group
  # reaches every process of the command, also one whose parent has ended.
  set -m
  /bin/bash "$lab/team-feed.sh" "$folder/inbox" "$(cat "$folder/lead")" "${command[@]}" >"$folder/pipe" &
  group=$!
  set +m
  wait "$group"
  exit $?
}

# Runs at every end of `run`: the command ended, `run` failed, or the task was
# stopped. The last line of the stream is written once no process of the command
# is left, because the mod destroys the teammate's worktree after that line.
# Claude Code kills a stopped task outright about 1.4 seconds after the signal,
# so a process gets 0.6 seconds to end by itself, and this function must not
# take longer than that second.
finish() {
  code=$?
  trap - EXIT TERM INT HUP
  [ "$status" = stopped ] || status=$code
  # The braces keep bash from printing that a process was terminated.
  {
    if [ -n "$group" ]; then
      kill -TERM -- "-$group"
      wait "$group"
      tries=0
      while kill -0 -- "-$group" && [ "$tries" -lt 3 ]; do
        sleep 0.2
        tries=$((tries + 1))
      done
      kill -KILL -- "-$group"
    fi
    [ -z "$viewer" ] || wait "$viewer"
  } 2>/dev/null
  printf '{"type":"lab_end","status":"%s"}\n' "$status" >>"$folder/stream"
  rm -f "$folder/pipe" "$folder/inbox"
}

case "${1:-}" in
  prepare) shift && prepare "$@" ;;
  run) run "$2" ;;
  discard) case "$2" in "$base"/headless.*) rm -rf "$2" ;; esac ;;
  *)
    echo 'usage: team-headless.sh prepare <cwd> <lead pid> <command>... | run <folder> | discard <folder>' >&2
    exit 2
    ;;
esac
