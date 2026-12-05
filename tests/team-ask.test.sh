#!/usr/bin/env bash
# Checks team-ask.sh. The script has one state folder, so the test works in it
# under names no session uses.
set -u
lab="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
dir="/tmp/claude-lab-$(id -u)"
lead="lead-test-$$"
other="other-test-$$"
team="session-test-$$"
otherteam="session-other-$$"
trap 'rm -rf "$dir/$lead" "$dir/$other" "$dir/mate@$team.ask" "$dir/mate@$otherteam.ask" "$dir/mate2@$team.ask"' EXIT
failed=0

check() {
  if "${@:2}"; then echo "pass: $1"; else
    echo "FAIL: $1"
    failed=1
  fi
}
ask=(bash "$lab/team-ask.sh")
# Run as the lead's PostToolUse hook does, so that the team file is the real one.
mkdir -p "$dir/$lead" "$dir/$other"
echo "$team" >"$dir/$lead/team"
echo "$otherteam" >"$dir/$other/team"

note=$'{"tool":"Bash","call":"echo \\"hi\\" `id` $(id) \\\\ x\\nrm y","reason":"r"}'
"${ask[@]}" keep "mate@$team" "$note"
check "a kept note comes back byte for byte through the team file" \
  test "$("${ask[@]}" take "$lead" mate; printf x)" = "$note"$'x'
check "the note has mode 600" test "$(stat -f %Lp "$dir/mate@$team.ask" 2>/dev/null || stat -c %a "$dir/mate@$team.ask")" = 600
check "keeping leaves no temporary file" test -z "$(find "$dir" -name '.ask.*' -newer "$dir/$lead/team" 2>/dev/null)"

"${ask[@]}" keep "mate@$team" '{"tool":"Edit","call":"b","reason":""}'
check "a second keep replaces the first whole" \
  test "$("${ask[@]}" take "$lead" mate)" = '{"tool":"Edit","call":"b","reason":""}'

"${ask[@]}" keep "mate@$otherteam" '{"tool":"Bash","call":"other","reason":""}'
check "take reads only the lead's own team" \
  test "$("${ask[@]}" take "$lead" mate)" = '{"tool":"Edit","call":"b","reason":""}'
check "another lead reads its own team's note" \
  test "$("${ask[@]}" take "$other" mate)" = '{"tool":"Bash","call":"other","reason":""}'

out=$("${ask[@]}" take "$lead" nobody)
status=$?
check "take with no note prints nothing and fails" test -z "$out" -a "$status" != 0
out=$("${ask[@]}" take "no-lead-$$" mate)
status=$?
check "take with no team file prints nothing and fails" test -z "$out" -a "$status" != 0

exit "$failed"
