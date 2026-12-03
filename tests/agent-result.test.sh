#!/usr/bin/env bash
# Checks agent-result.sh with the hook inputs Claude Code 2.1.334 sends. The hook
# has one state folder, so the test works in it under names no session uses.
set -u
lab="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
dir="/tmp/claude-lab-$(id -u)"
lead="lead-test-$$"
mate="mate-test-$$"
team="session-test-$$"
report="$dir/mate@$team.report"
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
hook=(bash "$lab/agent-result.sh")

# One turn of the teammate "mate": Stop receives the answer, then TeammateIdle.
finish() {
  jq -n --arg s "$mate" --arg text "$1" '{hook_event_name: "Stop", session_id: $s,
    last_assistant_message: $text, transcript_path: "/dev/null"}' | "${hook[@]}"
  jq -n --arg s "$mate" --arg t "$team" '{hook_event_name: "TeammateIdle",
    session_id: $s, teammate_name: "mate", team_name: $t}' | "${hook[@]}"
}

# The lead's Agent call as the model wrote it, and the hook input after it.
# Claude Code drops run_in_background from tool_input: only the transcript has it.
agent_call() {
  jq -cn --arg id "$1" --argjson input "$2" '{type: "assistant", message: {content:
    [{type: "tool_use", id: $id, name: "Agent", input: $input}]}}' >>"$work/lead.jsonl"
  jq -n --arg id "$1" --arg s "$lead" --arg t "$team" --arg path "$work/lead.jsonl" '{
    hook_event_name: "PostToolUse", session_id: $s, tool_use_id: $id,
    transcript_path: $path, tool_input: {name: "mate", prompt: "p"},
    tool_response: {status: "teammate_spawned", agent_id: "mate@\($t)", name: "mate",
      team_name: $t, tmux_pane_id: ""}}'
}

finish "full answer"
check "an answer is kept when no Agent call waits for it" \
  test "$(jq -r .text "$report" 2>/dev/null)" = "full answer"
rm -f "$report"

agent_call toolu_bg '{"name": "mate", "run_in_background": true}' | "${hook[@]}" >"$work/bg.out" &
pid=$!
sleep 2
if kill -0 "$pid" 2>/dev/null; then
  kill "$pid"
  check "a background call returns at once" false
else
  check "a background call returns at once" test ! -s "$work/bg.out"
fi
wait "$pid" 2>/dev/null
check "the lead's folder names its team" test "$(cat "$dir/$lead/team" 2>/dev/null)" = "$team"

agent_call toolu_fg '{"name": "mate"}' | "${hook[@]}" >"$work/fg.out" &
pid=$!
sleep 2
check "a call without run_in_background waits" kill -0 "$pid"
finish "held answer"
rm -f "$dir/$lead/mate.waiting"
wait "$pid"
check "the waiting call returns the answer as its result" test "$(jq -r \
  '.hookSpecificOutput.updatedToolOutput.content[0].text' "$work/fg.out" 2>/dev/null)" = "held answer"

exit "$failed"
