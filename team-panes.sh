#!/usr/bin/env bash
# Hook for sessions inside the claude-lab tmux layout.
# - A teammate that finishes its turn is hidden, not stopped: its pane moves to a
#   background tmux window named after it, so it stays available for follow-ups.
# - A hidden teammate that starts using tools again comes back beside the lead,
#   when the lead's window has room for it.
# - Before the lead starts a teammate, the oldest teammates in its window move
#   to background windows until one more fits. They keep working there.
# - When the lead exits, the layout closes and every teammate goes with it.
input=$(cat)
[ -n "${TMUX_PANE:-}" ] || exit 0
# $TMUX is socket,server-pid,session. After a kill-server a new layout can reuse
# the socket and the pane ids, and a hook from the old session must not touch it.
IFS=, read -r _ born_in _ <<<"${TMUX:-}"
[ "$(tmux display-message -p '#{pid}' 2>/dev/null)" = "$born_in" ] || exit 0
lead=$(tmux show-options -gqv @lab_lead 2>/dev/null)
[ -n "$lead" ] || exit 0

window_of() { tmux display-message -p -t "$1" '#{window_id}'; }
# The teammates in the lead's window, oldest first: "<pane id> <name>".
shown() {
  tmux list-panes -t "$lead" -F '#{pane_id} #{pane_title}' | grep -v "^$lead " | sort -t% -k2 -n
}
# How many teammates fit beside the lead with 3 rows each, the least that tmux
# can split again. Claude Code makes a new teammate by splitting one of them,
# and fails the Agent call when no pane can be split.
room() { echo $((($(tmux display-message -p -t "$lead" '#{pane_height}') + 1) / 4)); }

case "$(jq -r '.hook_event_name' <<<"$input")" in
  Stop | TeammateIdle)
    [ "$TMUX_PANE" != "$lead" ] || exit 0
    [ "$(window_of "$TMUX_PANE")" = "$(window_of "$lead")" ] || exit 0
    name=$(jq -r '.teammate_name // empty' <<<"$input")
    if [ -z "$name" ]; then
      transcript=$(jq -r '.transcript_path // empty' <<<"$input")
      name=$(head -n 40 "$transcript" 2>/dev/null | jq -r '.agentName // empty' 2>/dev/null | head -n 1)
    fi
    tmux break-pane -d -s "$TMUX_PANE" -n "${name:-teammate}"
    ;;
  PreToolUse)
    if [ "$TMUX_PANE" = "$lead" ]; then
      [ "$(jq -r '.tool_name' <<<"$input")" = Agent ] || exit 0
      extra=$(($(shown | wc -l) - $(room) + 1))
      [ "$extra" -le 0 ] || shown | head -n "$extra" | while read -r pane name; do
        tmux break-pane -d -s "$pane" -n "${name:-teammate}"
      done
      tmux select-layout -t "$(window_of "$lead")" main-vertical
      exit 0
    fi
    [ "$(window_of "$TMUX_PANE")" != "$(window_of "$lead")" ] || exit 0
    [ "$(shown | wc -l)" -lt "$(room)" ] || exit 0
    tmux join-pane -d -h -s "$TMUX_PANE" -t "$lead" &&
      tmux select-layout -t "$(window_of "$lead")" main-vertical
    ;;
  SessionEnd)
    [ "$TMUX_PANE" = "$lead" ] || exit 0
    case "$(jq -r '.reason' <<<"$input")" in clear | resume) exit 0 ;; esac
    tmux kill-session -t "$lead"
    ;;
esac
exit 0
