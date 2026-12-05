#!/usr/bin/env bash
# Checks team-feed.sh with small commands in place of a teammate's process.
set -u
lab="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
work=$(cd "$(mktemp -d)" && pwd -P)
trap 'rm -rf "$work"' EXIT
feed=(bash "$lab/team-feed.sh")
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
no_tail() { ! pgrep -f "tail -n [+]1 -f $1" >/dev/null; }
# A process that this shell did not start, so that it is gone as soon as it ends.
lead_for() { sh -c "sleep $1 >/dev/null 2>&1 & echo \$!"; }

# The command ends by itself while the lead runs.
inbox="$work/one.inbox"
echo first >"$inbox"
"${feed[@]}" "$inbox" $$ /bin/sh -c 'read a; read b; echo "$a $b"; exit 3' >"$work/one.out" 2>"$work/one.err" &
run=$!
sleep 1
echo second >>"$inbox"
check "the script ends when the command ends" ended "$run"
wait "$run"
check "with the command's exit code" test $? = 3
check "a line that is appended later reaches the command" test "$(cat "$work/one.out")" = "first second"
check "the inbox is removed" test ! -e "$inbox"
check "no tail is left" no_tail "$inbox"
check "the script prints nothing of its own" test ! -s "$work/one.err"

# The lead goes while the command waits for input.
inbox="$work/two.inbox"
echo first >"$inbox"
"${feed[@]}" "$inbox" "$(lead_for 2)" /bin/sh -c 'while read line; do echo "$line"; done; echo end' >"$work/two.out" 2>/dev/null &
run=$!
check "when the lead is gone, the command reads the end of its input" ended "$run"
check "after it has read the inbox" test "$(tr '\n' ' ' <"$work/two.out")" = "first end "
check "the inbox is removed" test ! -e "$inbox"
check "no tail is left" no_tail "$inbox"

# A lead that is gone from the start.
true &
wait $!
inbox="$work/three.inbox"
echo first >"$inbox"
"${feed[@]}" "$inbox" $! /bin/sh -c 'read a; echo "$a"' >"$work/three.out" 2>/dev/null &
run=$!
check "a command whose lead cannot be seen still ends" ended "$run"
check "after it has read the inbox" test "$(cat "$work/three.out")" = first

# A shim named tail stands first on the PATH.
mkdir "$work/shims"
printf '#!/bin/sh\nexec /usr/bin/tail "$@"\n' >"$work/shims/tail"
chmod +x "$work/shims/tail"
inbox="$work/four.inbox"
echo first >"$inbox"
PATH="$work/shims:$PATH" "${feed[@]}" "$inbox" $$ /bin/sh -c 'read a' 2>/dev/null &
run=$!
check "a shim named tail does not keep the script from ending" ended "$run"
check "no tail is left" no_tail "$inbox"

exit "$failed"
