#!/usr/bin/env bash
# Checks team-panes.sh on a tmux server of its own: a window of 120 columns and
# 24 rows with the lead on the left, which has 6 slots.
set -u
lab="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
server="lab-test-$$"
t=(tmux -L "$server")
trap '"${t[@]}" kill-server 2>/dev/null' EXIT
failed=0

check() {
  if "${@:2}"; then echo "pass: $1"; else
    echo "FAIL: $1"
    failed=1
  fi
}
# Runs the hook as the session in pane $1, with the hook input $2.
hook() {
  TMUX="$("${t[@]}" display-message -p '#{socket_path},#{pid},0')" TMUX_PANE="$1" \
    bash "$lab/team-panes.sh" <<<"$2"
}
# The titles of the panes beside the lead, top to bottom, on one line.
beside() { "${t[@]}" list-panes -t "$lead" -F '#{pane_title}' | tail -n +2 | tr '\n' ' '; }
pane_of() { "${t[@]}" list-panes -s -t test -F '#{pane_id} #{pane_title}' | awk -v n="$1" '$2 == n {print $1}'; }
# What Claude Code does for a new teammate: a split of the lead's window.
teammate() {
  local pane
  pane=$("${t[@]}" split-window -d -h -P -F '#{pane_id}' -t "$lead" 'sleep 300') || return
  "${t[@]}" select-pane -t "$pane" -T "$1"
  "${t[@]}" select-pane -t "$lead"
}
# The terminal's title as a client gets it, for the session in pane $1 (default
# the lead). -u: without it tmux prints _ for the marks.
title() {
  "${t[@]}" -u display-message -p -t "${1:-$lead}" "$("${t[@]}" show-options -gv set-titles-string)"
}
# The dots of the title: what follows the lead's mark and name "lead".
dots() {
  local x
  x=$(title)
  x=${x#"✳ lead"}
  x=${x#"● lead"}
  echo "${x# }"
}
# How many times $2 shows in $1.
count() { printf %s "$1" | grep -o "$2" | wc -l | tr -d ' '; }
stop='{"hook_event_name": "Stop"}'
agent_call='{"hook_event_name": "PreToolUse", "tool_name": "Agent"}'
tool_call='{"hook_event_name": "PreToolUse", "tool_name": "Bash"}'

lead=$("${t[@]}" new-session -d -s test -P -F '#{pane_id}' -x 120 -y 24 'sleep 300')
"${t[@]}" select-pane -t "$lead" -T lead
"${t[@]}" set -g @lab_lead "$lead"
"${t[@]}" source-file "$lab/layout.tmux.conf"
# The launcher does the same: a new lead waits for the person.
"${t[@]}" set -p -t "$lead" @lab_idle 1

check "a new lead that waits shows its mark and name" test "$(title)" = "✳ lead"
hook "$lead" "$tool_call"
check "the lead shows ● when it uses a tool" test "$(title)" = "● lead"
hook "$lead" "$stop"
check "the lead shows ✳ when its turn ends" test "$(title)" = "✳ lead"
prompt_output=$(hook "$lead" '{"hook_event_name": "UserPromptSubmit", "prompt": "hi"}' 2>&1)
check "the lead shows ● when the person sends a prompt" test "$(title)" = "● lead"
check "the prompt hook prints nothing" test -z "$prompt_output"
hook "$lead" '{"hook_event_name": "TeammateIdle"}'
check "a TeammateIdle event leaves the lead's mark alone" test "$(title)" = "● lead"
"${t[@]}" select-pane -t "$lead" -T '✳ fix-login'
check "the name loses the ✳ that Claude Code puts before it" test "$(title)" = "● fix-login"
"${t[@]}" select-pane -t "$lead" -T "$("${t[@]}" display-message -p '#{host}')"
folder=$(basename "$("${t[@]}" display-message -p -t "$lead" '#{pane_current_path}')")
check "while the pane title is the host name, the name is the folder" test "$(title)" = "● claude-lab: $folder"
"${t[@]}" select-pane -t "$lead" -T lead

started=0
for n in 1 2 3 4 5 6; do
  hook "$lead" "$agent_call"
  teammate "m$n" && started=$((started + 1))
done
check "six teammates start and each has a slot" test "$started $(beside)" = "6 m6 m5 m4 m3 m2 m1 "

check "six working teammates show six ●" test "$(count "$(dots)" ●) $(count "$(dots)" ○)" = "6 0"
"${t[@]}" select-pane -t "$(pane_of m3)"
focused=$(title "$(pane_of m3)")
check "with a teammate focused, the title still names the lead" test "${focused#"● lead ●"}" != "$focused"
"${t[@]}" select-pane -t "$lead"

hook "$lead" "$tool_call"
check "another tool of the lead changes nothing" test "$(beside)" = "m6 m5 m4 m3 m2 m1 "

for n in 7 8 9 10 11 12; do
  hook "$lead" "$agent_call"
  teammate "m$n" && started=$((started + 1))
done
check "twelve teammates start in a window with six slots" test "$started" = 12
check "five have a slot and the overview is last" test "$(beside)" = "m12 m11 m10 m9 m8 overview "
check "twelve teammates show twelve ●, and the lead and the overview none" \
  test "$(count "$(dots)" ●) $(count "$(dots)" ○)" = "12 0"
check "the oldest work in background windows named after them" \
  test "$("${t[@]}" display-message -p -t "$(pane_of m1)" '#{window_name}')" = m1

hook "$(pane_of m1)" "$tool_call"
check "a teammate without a slot stays there while all slots are taken" \
  test "$(beside)" = "m12 m11 m10 m9 m8 overview "

hook "$(pane_of m12)" '{"hook_event_name": "Stop", "teammate_name": "m12"}'
check "the slot of a finished teammate goes to the oldest one waiting" \
  test "$(beside)" = "m1 m11 m10 m9 m8 overview "

for n in 2 3 4 5 6 7; do hook "$(pane_of "m$n")" '{"hook_event_name": "Stop"}'; done
check "the overview closes when every working teammate has a slot" \
  test "$(beside)" = "m1 m11 m10 m9 m8 "

hook "$(pane_of m12)" "$tool_call"
check "a finished teammate that works again gets a slot" test "$(beside)" = "m12 m1 m11 m10 m9 m8 "
check "six finished teammates show ○ and six working ones show ●" \
  test "$(count "$(dots)" ●) $(count "$(dots)" ○)" = "6 6"

# The layout ends with its last terminal. Last in the file, because it ends the
# server. Control-mode clients read from fifos and need no terminal: closing the
# write end of a fifo ends its client. The second client closes fd 8, or it
# would hold the first fifo open.
alive() { "${t[@]}" has-session -t test 2>/dev/null; }
gone() { ! alive; }
# Waits up to 5 seconds for command $@ to succeed.
within() {
  local i
  for i in $(seq 1 50); do
    "$@" && return 0
    sleep 0.1
  done
  return 1
}
fifos=$(mktemp -d)
trap '"${t[@]}" kill-server 2>/dev/null; rm -rf "$fifos"' EXIT
clients() { [ "$("${t[@]}" list-clients 2>/dev/null | grep -c .)" = "$1" ]; }
check "the session lives before any terminal attaches" alive
mkfifo "$fifos/a" "$fifos/b"
"${t[@]}" -C attach -t test <"$fifos/a" >/dev/null 2>&1 &
exec 8>"$fifos/a"
"${t[@]}" -C attach -t test <"$fifos/b" >/dev/null 2>&1 8>&- &
exec 9>"$fifos/b"
check "two terminals attach" within clients 2
exec 8>&-
check "one terminal closes" within clients 1
sleep 0.5
check "the layout stays while the other terminal is open" alive
exec 9>&-
check "the layout ends when the last terminal closes" within gone

exit "$failed"
