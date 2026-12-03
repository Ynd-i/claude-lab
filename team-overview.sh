#!/usr/bin/env bash
# The overview pane of the claude-lab layout. team-panes.sh opens it in the last
# slot when more teammates work than the lead's window has slots. It lists every
# teammate that has no pane there, the working ones first.
lead=$(tmux show-options -gqv @lab_lead)
home=$(tmux display-message -p -t "$lead" '#{window_id}')
session=$(tmux display-message -p -t "$lead" '#{session_id}')
printf '\033]2;overview\033\\'

while :; do
  rows=$(tmux list-panes -s -t "$session" -F \
    '#{window_id} #{?@lab_idle,2 idle,1 working} #{window_index} #{pane_title}' |
    awk -v home="$home" '$1 != home {print $2, $3, $4, $5}' | sort -k1,1n -k3,3n |
    awk '{printf "%3s  %-7s  %s\n", $3, $2, $4}')
  printf '\033[H\033[J%s without a pane. Prefix + number shows one.\n' "$(grep -c working <<<"$rows") working"
  head -n $(($(tput lines) - 2)) <<<"$rows"
  sleep 2
done
