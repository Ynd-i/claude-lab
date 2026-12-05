#!/usr/bin/env bash
# Checks usage.sh on transcripts of its own: a lead with three requests and a
# refused call, a teammate with two requests, and a side agent of the teammate
# with one. Then a headless lead, whose teammates are found by their notes.
set -u
export TZ=UTC
lab="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
work=$(cd "$(mktemp -d)" && pwd -P)
id="$(printf '%08d' $$)-lab-test"
meter="/tmp/claude-lab-$(id -u)/$id.meter"
hid="h$(printf '%07d' $$)-headless-lead"
trap 'rm -rf "$work" "$meter" "${meter%/*}/$hid"' EXIT
failed=0

check() {
  if "${@:2}"; then echo "pass: $1"; else
    echo "FAIL: $1"
    failed=1
  fi
}
# One transcript row of the request $1 at the time $2, with its usage: input,
# output, 5-minute write, 1-hour write, read.
row() {
  jq -cn --arg id "$1" --arg at "2026-12-03T$2.123Z" --argjson u "[$3]" --arg cwd "$PWD" '{
    type: "assistant", cwd: $cwd, version: "9.9.9", timestamp: $at, message: {id: $id, model: "claude-haiku-5-5", usage: {
      input_tokens: $u[0], output_tokens: $u[1], cache_read_input_tokens: $u[4],
      cache_creation_input_tokens: ($u[2] + $u[3]),
      cache_creation: {ephemeral_5m_input_tokens: $u[2], ephemeral_1h_input_tokens: $u[3]}}}}'
}

mkdir -p "$work/project" && cd "$work/project" || exit 1
folder="$work/projects/$(printf '%s' "$PWD" | sed 's/[^A-Za-z0-9]/-/g')"
mkdir -p "$folder/mate-session/subagents" "${meter%/*}"
{
  row m1 10:00:00 '10, 100, 0, 1000, 0'
  row m1 10:00:01 '10, 100, 0, 1000, 0'
  row m2 10:01:00 '5, 50, 0, 0, 1000'
  jq -cn '{type: "user", timestamp: "2026-12-03T10:01:30.000Z", message: {content: [{
    type: "tool_result", is_error: true, content: "Failed to create teammate pane: no space"}]}}'
  jq -cn '{type: "user", timestamp: "2026-12-03T10:01:40.000Z", message: {content: [{
    type: "tool_result", is_error: true, content: "File does not exist."}]}}'
  row m3 10:20:00 '5, 50, 0, 1100, 0'
} >"$folder/$id.jsonl"
{
  jq -cn --arg team "session-${id:0:8}" '{type: "user", agentName: "mate", teamName: $team}'
  row t1 10:02:00 '4, 20, 0, 500, 200'
  row t2 10:10:00 '4, 10, 0, 0, 700'
} >"$folder/mate-session.jsonl"
row s1 10:03:00 '2, 30, 300, 0, 0' >"$folder/mate-session/subagents/agent-1.jsonl"
start=$(jq -n '"2026-12-03T10:00:00Z" | fromdateiso8601')
printf '%s 10 80\n%s 12 80\n%s 14 81\n' "$start" "$((start + 60))" "$((start + 1200))" >"$meter"

out=$(CLAUDE_CONFIG_DIR="$work" bash "$lab/usage.sh")
cells() { awk -v agent="$1" '$1 == agent { $1 = ""; print }' <<<"$out" | sed 's/^ //'; }

check "the newest lab session of the folder is found" grep -q "^Lab session ${id:0:8}: the lead, 1 teammate and 1 side agent," <<<"$out"
check "a request counts once, and a late one that rewrites the cache is cold" \
  test "$(cells lead)" = "haiku-5-5 3 20 0 2.1k 1k 200 5.3k 1 1"
check "a late request that reads the cache is not cold" \
  test "$(cells mate)" = "haiku-5-5 2 8 0 500 900 30 1.2k 1 0"
check "a side agent has its own row" test "$(cells mate/side-1)" = "haiku-5-5 1 2 300 0 0 30 527 0 0"
check "the total adds the rows" test "$(cells total)" = "- 6 30 300 2.6k 1.9k 260 7.1k 2 1"
check "a 5-minute cache write is named" \
  grep -qx '5-minute cache writes: 300 tokens, by mate/side-1.' <<<"$out"
check "an expired cache is named" grep -qx 'Came back to an expired cache: lead (1).' <<<"$out"
check "the meter shows its first and last values" \
  grep -qx 'Meter: 5-hour 10% to 14%, 7-day 80% to 81%.' <<<"$out"
check "the reads that a 5-minute cache would have lost are counted" \
  grep -q '^Against a 5-minute cache, by the API.s prices: 1 request came back after 5 to 60 idle minutes and read 700 tokens' <<<"$out"

saved=$(CLAUDE_CONFIG_DIR="$work" CLAUDE_LAB_RECORDS="$work/records" bash "$lab/usage.sh" --save)
tab=$(printf '\t')
check "--save writes one record per session and prints its path" \
  test "$saved" = "$work/records/20261203-1000-project-${id:0:8}.md"
check "the record explains its own columns" grep -q '^## How to read this$' "$saved"
check "the record holds the report" grep -qx 'Came back to an expired cache: lead (1).' "$saved"
check "the record has every request with its gap" \
  grep -qx "10:20:00${tab}lead${tab}haiku-5-5${tab}5${tab}0${tab}1100${tab}0${tab}50${tab}1140${tab}cold" "$saved"
check "the record has the meter over time" grep -qx "10:20:00${tab}14${tab}81" "$saved"
check "the record has a refused call" \
  grep -qx "10:01:30${tab}lead${tab}Failed to create teammate pane: no space" "$saved"
check "an ordinary tool error is left out" bash -c '! grep -q "File does not exist" "$1"' _ "$saved"

end() { jq -cn --arg path "$1" '{hook_event_name: "SessionEnd", reason: "other", transcript_path: $path}'; }
end "$folder/mate-session.jsonl" | CLAUDE_LAB_RECORDS="$work/hook" bash "$lab/usage.sh" --hook
end "$folder/$id.jsonl" | CLAUDE_LAB_RECORDS="$work/hook" bash "$lab/usage.sh" --hook
for _ in $(seq 100); do
  [ ! -s "$work/hook/$(basename "$saved")" ] || break
  sleep 0.1
done
check "the lead's SessionEnd saves the record, and a teammate's saves none" \
  test "$(ls "$work/hook" 2>/dev/null)" = "$(basename "$saved")"
check "a folder without a lab session says so" \
  grep -q 'No lab session found' <<<"$(cd "$work" && CLAUDE_CONFIG_DIR="$work" bash "$lab/usage.sh" 2>&1)"

# A headless lead: its teammates have no teamName, and the lab notes each one as
# <dir>/<lead>/<teammate session>.headless. A teammate that worked in a git
# worktree has its transcript in the project folder of that worktree.
wt="$work/projects/$(printf '%s' "$PWD/.claude/lab-worktrees/4242/fix-bug.abc123" | sed 's/[^A-Za-z0-9]/-/g')"
mkdir -p "$wt/fb-session-2/subagents"
{
  row l1 09:59:00 '5, 50, 0, 1000, 0'
  row l2 09:59:30 '5, 50, 0, 0, 1000'
} >"$folder/$hid.jsonl"
{
  row a1 10:00:00 '10, 100, 0, 1000, 0'
  row a2 10:00:30 '6, 40, 0, 0, 1000'
} >"$folder/cl-session-1.jsonl"
{
  row b1 10:01:00 '3, 20, 0, 500, 0'
  row b2 10:01:20 '3, 10, 0, 0, 500'
} >"$wt/fb-session-2.jsonl"
row s1 10:02:00 '2, 30, 300, 0, 0' >"$wt/fb-session-2/subagents/agent-1.jsonl"
row c1 10:03:00 '1, 10, 0, 200, 0' >"$folder/cl-session-3.jsonl"
bash "$lab/usage.sh" --teammate "$hid" cl-session-1 count-lines
bash "$lab/usage.sh" --teammate "$hid" fb-session-2 fix-bug
bash "$lab/usage.sh" --teammate "$hid" cl-session-3 count-lines
bash "$lab/usage.sh" --teammate "$hid" ghost-session-4 never-ran
hout=$(CLAUDE_CONFIG_DIR="$work" bash "$lab/usage.sh" "$hid")
hcells() { awk -v agent="$1" '$1 == agent { $1 = ""; print }' <<<"$hout" | sed 's/^ //'; }

check "a headless lead counts its noted teammates and their side agents" \
  grep -q "^Lab session ${hid:0:8}: the lead, 3 teammates and 1 side agent," <<<"$hout"
check "the lead of headless teammates has its own row" test "$(hcells lead)" = "haiku-5-5 2 10 0 1k 1k 100 2.6k 0 0"
check "a headless teammate has its own row" test "$(hcells count-lines)" = "haiku-5-5 2 16 0 1k 1k 140 2.8k 0 0"
check "a teammate that worked in a git worktree is found in the project folder of that worktree" \
  test "$(hcells fix-bug)" = "haiku-5-5 2 6 0 500 500 30 1.2k 0 0"
check "the side agent of a worktree teammate has a row" test "$(hcells fix-bug/side-1)" = "haiku-5-5 1 2 300 0 0 30 527 0 0"
check "a name that occurs again gets a number" test "$(hcells count-lines.2)" = "haiku-5-5 1 1 0 200 0 10 451 0 0"
check "a note with no transcript has no row" bash -c '! grep -q "^never-ran" <<<"$1"' _ "$hout"

hsaved=$(CLAUDE_CONFIG_DIR="$work" CLAUDE_LAB_RECORDS="$work/headless-records" bash "$lab/usage.sh" --save "$hid")
check "--save of a headless lead has a row of the worktree teammate in the request table" \
  grep -qx "10:01:20${tab}fix-bug${tab}haiku-5-5${tab}3${tab}0${tab}0${tab}500${tab}10${tab}20${tab}" "$hsaved"

[ "$failed" = 0 ] || printf '%s\n%s\n' "$out" "$hout"
exit "$failed"
