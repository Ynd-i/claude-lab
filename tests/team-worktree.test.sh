#!/usr/bin/env bash
# Checks team-worktree.sh, and the hooks that call it, on a git repository of
# its own. The notes go to the lab's one state folder, under names no session
# uses.
set -u
lab="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
dir="/tmp/claude-lab-$(id -u)"
lead="lead-test-$$"
team="session-test-$$"
work=$(cd "$(mktemp -d)" && pwd -P)
repo="$work/repo"
trap 'rm -rf "$work" "$dir/$lead" "$dir/mate@$team.worktree"' EXIT
export CLAUDE_LAB_PID=$$
worktree=(bash "$lab/team-worktree.sh")
failed=0

check() {
  if "${@:2}"; then echo "pass: $1"; else
    echo "FAIL: $1"
    failed=1
  fi
}
# Destroying runs detached from the hook: wait for the folder to go.
gone() {
  for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do
    [ -d "$1" ] || return 0
    sleep 0.5
  done
  return 1
}
branch_of() { git -C "$repo" branch --list "lab/${1##*/}"; }
session_end() { jq -n --arg cwd "$repo" --arg path "$1" '{hook_event_name: "SessionEnd",
  reason: "other", cwd: $cwd, transcript_path: $path}' | "${worktree[@]}"; }

git init -q -b main "$repo"
git -C "$repo" config user.name test
git -C "$repo" config user.email test@example.com
echo one >"$repo/file"
git -C "$repo" add file
git -C "$repo" commit -q -m first

# The lead's Agent call asks for a worktree.
call=$(jq -n --arg cwd "$repo" --arg s "$lead" '{tool_name: "Agent", cwd: $cwd, session_id: $s,
  tool_use_id: "toolu_w", tool_input: {name: "mate", prompt: "p", isolation: "worktree",
  model: "sonnet"}}' | bash "$lab/guard-agent.sh")
path=$(cat "$dir/$lead/toolu_w.worktree" 2>/dev/null)
check "a call that asks for a worktree gets one at the lead's commit" \
  test "$(git -C "${path:-/nowhere}" rev-parse HEAD 2>/dev/null)" = "$(git -C "$repo" rev-parse HEAD)"
check "the call keeps its other fields and loses the isolation" test "$(jq -c \
  '.hookSpecificOutput.updatedInput | [.name, .model, has("isolation")]' <<<"$call")" = '["mate","sonnet",false]'
check "the brief names the worktree" \
  grep -qF "$path" <<<"$(jq -r '.hookSpecificOutput.updatedInput.prompt' <<<"$call")"
check "the repository does not see the worktree as a change" test -z "$(git -C "$repo" status --porcelain)"

# The teammate starts, leaves work uncommitted, and ends.
jq -n --arg s "$lead" --arg t "$team" '{hook_event_name: "PostToolUse", session_id: $s,
  tool_use_id: "toolu_w", tool_response: {status: "teammate_spawned", agent_id: "mate@\($t)"}}' |
  bash "$lab/team-report.sh"
echo two >"$path/file"
jq -cn --arg t "$team" '{agentName: "mate", teamName: $t}' >"$work/mate.jsonl"
session_end "$work/mate.jsonl"
check "a teammate that ends has its worktree destroyed" gone "$path"
check "its uncommitted work is on its branch" \
  test "$(git -C "$repo" show "lab/${path##*/}:file" 2>/dev/null)" = two

clean=$("${worktree[@]}" create "$repo" clean)
"${worktree[@]}" destroy "$clean"
check "a worktree with no work leaves no folder and no branch" test ! -d "$clean" -a -z "$(branch_of "$clean")"

# The lead ends with two worktrees, one of them with a commit.
first=$("${worktree[@]}" create "$repo" first)
second=$("${worktree[@]}" create "$repo" second)
echo new >"$second/new"
git -C "$second" add new
git -C "$second" commit -q -m second
session_end /dev/null
check "the lead's end destroys every worktree it owns" gone "$first"
check "and the second one too" gone "$second"
check "a branch with a commit stays" test -n "$(branch_of "$second")"

# A lead that is gone left a worktree. Another lead still runs.
true &
wait $!
orphan=$(CLAUDE_LAB_PID=$! "${worktree[@]}" create "$repo" orphan)
alive=$("${worktree[@]}" create "$repo" alive)
"${worktree[@]}" sweep "$repo"
check "a sweep destroys the worktree of a lead that is gone" test ! -d "$orphan"
check "and keeps the worktree of a lead that runs" test -d "$alive"

exit "$failed"
