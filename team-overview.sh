#!/usr/bin/env bash
# The overview pane of the claude-lab layout. team-panes.sh opens it in the last
# slot when more teammates work than the lead's window has slots. It lists every
# teammate that has no pane there by window number and name, the working ones
# first and the idle ones in brackets.
lead=$(tmux show-options -gqv @lab_lead)
home=$(tmux display-message -p -t "$lead" '#{window_id}')
session=$(tmux display-message -p -t "$lead" '#{session_id}')
printf '\033]2;overview\033\\'

while :; do
  rows=$(tmux list-panes -s -t "$session" -F \
    '#{window_id} #{?@lab_idle,2,1} #{window_index} #{pane_title}' |
    awk -v home="$home" '$1 != home {print $2, $3, $4}' | sort -k1,1n -k2,2n)
  text=$(awk '{printf "%s%s", sep, ($1 == 1 ? $2 " " $3 : "[" $2 " " $3 "]"); sep = "   "}' <<<"$rows")
  printf '\033[H\033[J%s' "$({
    echo "$(grep -c '^1 ' <<<"$rows") working without a pane. Prefix + number shows one."
    fold -s -w "$(tput cols)" <<<"$text"
  } | head -n "$(tput lines)")"
  sleep 2
done
