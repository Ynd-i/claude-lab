#!/usr/bin/env bash
# Checks team-panes.sh on a tmux server of its own: a 120x24 window with the
# lead on the left, which holds 6 teammates with 3 rows each.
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
shown() { "${t[@]}" list-panes -t "$lead" -F '#{pane_title}' | grep -c '^mate'; }
teammate() {
  local pane
  pane=$("${t[@]}" split-window -d -P -F '#{pane_id}' -t "$lead" 'sleep 300')
  "${t[@]}" select-pane -t "$pane" -T "$1"
  "${t[@]}" select-layout -t "$lead" main-vertical
  echo "$pane"
}

lead=$("${t[@]}" new-session -d -P -F '#{pane_id}' -x 120 -y 24 'sleep 300')
"${t[@]}" set -g @lab_lead "$lead"
"${t[@]}" set -g main-pane-width 30%
for n in 1 2 3 4 5 6; do teammate "mate$n" >/dev/null; done
oldest=$("${t[@]}" list-panes -t "$lead" -F '#{pane_id} #{pane_title}' | awk '$2 == "mate1" {print $1}')

hook "$lead" '{"hook_event_name": "PreToolUse", "tool_name": "Bash"}'
check "another tool of the lead moves no teammate" test "$(shown)" = 6

hook "$lead" '{"hook_event_name": "PreToolUse", "tool_name": "Agent"}'
check "an Agent call leaves room for one more teammate" test "$(shown)" = 5
check "the oldest teammate moved to a background window named after it" \
  test "$("${t[@]}" display-message -p -t "$oldest" '#{window_name}')" = mate1
check "a teammate fits after the call" "${t[@]}" split-window -d -t "$lead" 'sleep 300'
"${t[@]}" select-layout -t "$lead" main-vertical

hook "$oldest" '{"hook_event_name": "PreToolUse", "tool_name": "Bash"}'
check "a hidden teammate stays hidden while the window is full" \
  test "$("${t[@]}" display-message -p -t "$oldest" '#{window_name}')" = mate1

shown_pane=$("${t[@]}" list-panes -t "$lead" -F '#{pane_id} #{pane_title}' | awk '$2 == "mate2" {print $1}')
hook "$shown_pane" '{"hook_event_name": "Stop", "teammate_name": "mate2"}'
hook "$oldest" '{"hook_event_name": "PreToolUse", "tool_name": "Bash"}'
check "it comes back once a teammate has finished" \
  test "$("${t[@]}" display-message -p -t "$oldest" '#{window_id}')" = \
  "$("${t[@]}" display-message -p -t "$lead" '#{window_id}')"

exit "$failed"
