#!/usr/bin/env bash
# Hook for sessions inside the claude-lab tmux layout.
# - A teammate that finishes its turn is hidden, not stopped: its pane moves to a
#   background tmux window named after it, so it stays available for follow-ups.
# - A hidden teammate that starts using tools again comes back beside the lead.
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
    [ "$TMUX_PANE" != "$lead" ] || exit 0
    [ "$(window_of "$TMUX_PANE")" != "$(window_of "$lead")" ] || exit 0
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
