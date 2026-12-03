#!/usr/bin/env bash
# Checks team-report.sh with the hook inputs Claude Code 2.1.334 sends. The hook
# has one state folder, so the test works in it under names no session uses.
set -u
lab="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
dir="/tmp/claude-lab-$(id -u)"
lead="lead-test-$$"
mate="mate-test-$$"
team="session-test-$$"
report="$dir/mate@$team.report"
answer=$'line one\nline "two"'
work=$(mktemp -d)
trap 'rm -rf "$work" "$dir/$lead" "$dir/$mate.answer" "$report"' EXIT
failed=0

check() {
  if "${@:2}"; then echo "pass: $1"; else
    echo "FAIL: $1"
    failed=1
  fi
}
# Called by its own name, so that $! is the hook's pid and not a wrapper's.
hook=(bash "$lab/team-report.sh")

# The lead's Agent call has started the teammate "mate".
jq -n --arg s "$lead" --arg t "$team" '{
  hook_event_name: "PostToolUse", session_id: $s, tool_input: {name: "mate", prompt: "p"},
  tool_response: {status: "teammate_spawned", agent_id: "mate@\($t)", name: "mate",
    team_name: $t, tmux_pane_id: ""}}' | "${hook[@]}" >"$work/call.out" &
pid=$!
sleep 2
if kill -0 "$pid" 2>/dev/null; then
  kill "$pid"
  check "an Agent call returns at once" false
else
  check "an Agent call returns at once" true
fi
wait "$pid" 2>/dev/null
check "the call keeps the result Claude Code gave it" test ! -s "$work/call.out"
check "the lead's folder names its team" test "$(cat "$dir/$lead/team" 2>/dev/null)" = "$team"

# One turn of the teammate: Stop receives the answer, then TeammateIdle.
jq -n --arg s "$mate" --arg text "$answer" '{hook_event_name: "Stop", session_id: $s,
  last_assistant_message: $text, transcript_path: "/dev/null"}' | "${hook[@]}"
jq -n --arg s "$mate" --arg t "$team" '{hook_event_name: "TeammateIdle",
  session_id: $s, teammate_name: "mate", team_name: $t}' | "${hook[@]}"
check "the teammate's answer is published as it was written" \
  test "$(cat "$report" 2>/dev/null)" = "$answer"

exit "$failed"
