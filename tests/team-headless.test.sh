#!/usr/bin/env bash
# Checks team-headless.sh with small commands in place of a teammate's process.
# The script has one state folder, so the test removes the folders it made.
set -u
lab="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
tmp=${TMPDIR:-/tmp}
base="${tmp%/}/claude-lab-$(id -u)"
work=$(cd "$(mktemp -d)" && pwd -P)
made=()
trap 'rm -rf "$work" "${made[@]}"' EXIT
headless=(bash "$lab/team-headless.sh")
failed=0

check() {
  if "${@:2}"; then echo "pass: $1"; else
    echo "FAIL: $1"
    failed=1
  fi
}
# The script runs in the background: wait for it to end, for 10 seconds at most.
ended() {
  for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do
    kill -0 "$1" 2>/dev/null || return 0
    sleep 0.5
  done
  return 1
}
# Waits until a file holds a text, for 10 seconds at most.
holds() {
  for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do
    grep -q -- "$2" "$1" 2>/dev/null && return 0
    sleep 0.5
  done
  return 1
}
last_line() { tail -n 1 "$1"; }
said='{"type":"assistant","message":{"content":[{"type":"text","text":"hello there"},{"type":"tool_use","name":"Bash","input":{"command":"wc -l a.txt"}}]}}'
result='{"type":"result","subtype":"success","num_turns":2,"duration_ms":5300,"result":"3"}'

# A folder is prepared.
folder=$(echo 'the brief' | "${headless[@]}" prepare "$work" $$ /bin/sh -c 'read line; echo "$line"; exit 3')
made+=("$folder")
check "prepare prints a folder of its own" test -d "$folder" -a "${folder#"$base"/headless.}" != "$folder"
check "which only its owner reads" test "$(stat -f %Lp "$folder" 2>/dev/null || stat -c %a "$folder")" = 700
check "the inbox holds what prepare read" test "$(cat "$folder/inbox")" = 'the brief'
check "the stream is there and empty" test -f "$folder/stream" -a ! -s "$folder/stream"

# The command ends by itself.
"${headless[@]}" run "$folder" >"$work/one.out" 2>"$work/one.err"
check "run ends with the command's exit code" test $? = 3
check "the stream holds what the command printed" test "$(head -n 1 "$folder/stream")" = 'the brief'
check "and ends with the exit code" test "$(last_line "$folder/stream")" = '{"type":"lab_end","status":"3"}'
check "a line that is no JSON is printed as it is" test "$(cat "$work/one.out")" = 'the brief'
check "the inbox is removed" test ! -e "$folder/inbox"
check "run prints nothing of its own" test ! -s "$work/one.err"

# The command runs where it was prepared for, and gets each argument whole.
mkdir "$work/a folder"
folder=$(: | "${headless[@]}" prepare "$work/a folder" $$ /bin/sh -c 'pwd -P; printf "%s|" "$@"; echo' sh "two words" "a
line break" "it's")
made+=("$folder")
"${headless[@]}" run "$folder" >/dev/null 2>&1
check "the command runs in the folder it was prepared for" test "$(head -n 1 "$folder/stream")" = "$work/a folder"
check "an argument with a space, a line break or a quote arrives whole" test "$(sed -n '2,3p' "$folder/stream")" = "two words|a
line break|it's|"

# Each step of a teammate is one line.
folder=$(echo first | "${headless[@]}" prepare "$work" $$ /bin/sh -c "read line; echo '$said'; echo '$result'")
made+=("$folder")
"${headless[@]}" run "$folder" >"$work/steps.out" 2>/dev/null
check "what the teammate says is printed" grep -q '^[0-9:]* hello there$' "$work/steps.out"
check "a tool call is printed with its command" grep -q '^[0-9:]* > Bash wc -l a.txt$' "$work/steps.out"
check "the end of a turn is printed" grep -q '^[0-9:]* turn ended: success, 2 turns, 5 s$' "$work/steps.out"
check "the stream keeps the lines as the command printed them" test "$(sed -n 2p "$folder/stream")" = "$result"

# A line that is appended to the inbox reaches the command.
folder=$(echo first | "${headless[@]}" prepare "$work" $$ /bin/sh -c 'read a; read b; echo "$a $b"')
made+=("$folder")
"${headless[@]}" run "$folder" >/dev/null 2>&1 &
run=$!
sleep 1
echo second >>"$folder/inbox"
check "run ends when the command has read a later line" ended "$run"
check "and the command got both lines" test "$(head -n 1 "$folder/stream")" = 'first second'

# The task is stopped while the command runs.
folder=$(echo first | "${headless[@]}" prepare "$work" $$ /bin/sh -c 'echo started; sleep 3017')
made+=("$folder")
"${headless[@]}" run "$folder" >/dev/null 2>"$work/stop.err" &
run=$!
check "the command starts" holds "$folder/stream" started
kill -TERM "$run"
check "a stopped run ends" ended "$run"
check "and prints nothing of its own" test ! -s "$work/stop.err"
check "the stream ends with the stop" test "$(last_line "$folder/stream")" = '{"type":"lab_end","status":"stopped"}'
check "the command is gone" test -z "$(pgrep -f "sleep 301[7]")"
check "no tail is left" test -z "$(pgrep -f "tail -n [+]1 -f $folder/inbox")"
check "the inbox is removed" test ! -e "$folder/inbox"

# A process of the command outlives its parent and takes no signal to end.
folder=$(echo first | "${headless[@]}" prepare "$work" $$ /bin/sh -c 'trap "" TERM; echo started; while :; do sleep 1; done' stays-3019)
made+=("$folder")
"${headless[@]}" run "$folder" >/dev/null 2>&1 &
run=$!
check "a command that takes no signal to end starts" holds "$folder/stream" started
kill -TERM "$run"
check "its run still ends" ended "$run"
check "no process of the command is left when the stream ends" test -z "$(pgrep -f "stays-301[9]")"
check "and the stream ends with the stop" test "$(last_line "$folder/stream")" = '{"type":"lab_end","status":"stopped"}'

# The run fails before its command starts.
folder=$(echo first | "${headless[@]}" prepare "$work/gone" $$ /bin/sh -c 'echo never')
made+=("$folder")
"${headless[@]}" run "$folder" >/dev/null 2>&1
check "a run that cannot start fails" test $? = 1
check "and its stream still ends, with the exit code" test "$(last_line "$folder/stream")" = '{"type":"lab_end","status":"1"}'

# The state folder is someone else's, or old.
mkdir "$work/tmp" "$work/elsewhere"
ln -s "$work/elsewhere" "$work/tmp/claude-lab-$(id -u)"
check "prepare refuses a state folder that is a link" test -z "$(: | TMPDIR="$work/tmp" "${headless[@]}" prepare "$work" $$ true 2>/dev/null)"
mkdir -p "$work/tmp2/claude-lab-$(id -u)/headless.old" "$work/tmp2/claude-lab-$(id -u)/headless.running"
mkfifo "$work/tmp2/claude-lab-$(id -u)/headless.running/pipe"
touch -t 202001010000 "$work/tmp2/claude-lab-$(id -u)/headless.old" "$work/tmp2/claude-lab-$(id -u)/headless.running"
: | TMPDIR="$work/tmp2" "${headless[@]}" prepare "$work" $$ true >/dev/null
check "prepare removes a folder that a lead left long ago" test ! -e "$work/tmp2/claude-lab-$(id -u)/headless.old"
check "but not one whose command still runs" test -d "$work/tmp2/claude-lab-$(id -u)/headless.running"

# A folder is discarded.
"${headless[@]}" discard "$folder"
check "discard removes the folder" test ! -e "$folder"
"${headless[@]}" discard "$work"
check "discard leaves any other folder" test -d "$work"

exit "$failed"
