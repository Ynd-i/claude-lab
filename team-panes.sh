#!/usr/bin/env bash
# Hook for sessions inside the claude-lab tmux layout. The lead's window has
# slots beside the lead: up to 9, and fewer in a short window.
# - A working teammate has a slot. With more working teammates than slots, the
#   last slot is the overview (team-overview.sh), and the teammates without a
#   slot work in background windows.
# - A teammate that finishes its turn leaves its slot at once: its pane moves to a
#   background window named after it, where it waits for the lead to stop it
#   (mods/teammate-report). A hidden teammate that works again gets a slot.
# - Before the lead starts a teammate, one slot is freed for it. Claude Code
#   makes the teammate by splitting a pane of the lead's window, and fails the
#   Agent call when no pane can be split.
# - When the lead exits, the layout closes and every teammate goes with it.
# - The pane option @lab_idle says that a session finished its turn. On the
#   lead's pane it sets the lead's mark in the terminal's tab (layout.tmux.conf):
#   the launcher sets it, the lead's Stop sets it again, and the lead's
#   UserPromptSubmit and PreToolUse clear it.
input=$(cat)
[ -n "${TMUX_PANE:-}" ] || exit 0
# $TMUX is socket,server-pid,session. After a kill-server a new layout can reuse
# the socket and the pane ids, and a hook from the old session must not touch it.
IFS=, read -r _ born_in _ <<<"${TMUX:-}"
[ "$(tmux display-message -p '#{pid}' 2>/dev/null)" = "$born_in" ] || exit 0
lead=$(tmux show-options -gqv @lab_lead 2>/dev/null)
[ -n "$lead" ] || exit 0
lab="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
home=$(tmux display-message -p -t "$lead" '#{window_id}')
session=$(tmux display-message -p -t "$lead" '#{session_id}')

# One line per teammate, oldest first: "<pane> shown|hidden working|idle <name>".
teammates() {
  tmux list-panes -s -t "$session" -F \
    "#{pane_id} #{?#{==:#{window_id},$home},shown,hidden} #{?@lab_idle,idle,working} #{?@lab_overview,overview,teammate} #{pane_title}" |
    awk -v lead="$lead" '$1 != lead && $4 == "teammate" {print $1, $2, $3, $5}' | sort -t% -k2 -n
}
overview() {
  tmux list-panes -s -t "$session" -F '#{pane_id} #{?@lab_overview,overview,teammate}' |
    awk '$2 == "overview" {print $1}'
}
# How many panes fit beside the lead with 3 rows each, the least that tmux can
# split again.
slots() {
  local fit=$((($(tmux display-message -p -t "$lead" '#{pane_height}') + 1) / 4))
  echo $((fit < 9 ? fit : 9))
}

# Gives every working teammate a slot, or all slots but the last when there are
# more of them. $1 is 1 when the lead is about to start one more teammate.
arrange() {
  local reserve=${1:-0} working keep shown view last
  working=$(teammates | awk '$3 == "working"')
  keep=$(slots)
  [ $(($(grep -c . <<<"$working") + reserve)) -le "$keep" ] || keep=$((keep - 1))
  keep=$((keep - reserve))
  shown=$(awk '$2 == "shown"' <<<"$working" | grep -c .)
  if [ "$shown" -gt "$keep" ]; then
    awk '$2 == "shown"' <<<"$working" | head -n $((shown - keep)) | while read -r pane _ _ name; do
      tmux break-pane -d -s "$pane" -n "${name:-teammate}"
    done
  elif [ "$shown" -lt "$keep" ]; then
    awk '$2 == "hidden"' <<<"$working" | head -n $((keep - shown)) | while read -r pane _; do
      tmux join-pane -d -h -s "$pane" -t "$lead"
    done
  fi

  view=$(overview)
  if teammates | grep -q ' hidden working '; then
    if [ -z "$view" ]; then
      view=$(tmux split-window -d -h -P -F '#{pane_id}' -t "$lead" "bash \"$lab/team-overview.sh\"")
      tmux set-option -p -t "$view" @lab_overview 1
    fi
  elif [ -n "$view" ]; then
    tmux kill-pane -t "$view"
    view=
  fi
  tmux select-layout -t "$home" main-vertical
  [ -n "$view" ] || return 0
  last=$(tmux list-panes -t "$home" -F '#{pane_id}' | tail -n 1)
  [ "$last" = "$view" ] || tmux swap-pane -d -s "$view" -t "$last"
}

case "$(jq -r '.hook_event_name' <<<"$input")" in
  Stop | TeammateIdle)
    if [ "$TMUX_PANE" = "$lead" ]; then
      [ "$(jq -r '.hook_event_name' <<<"$input")" != Stop ] || tmux set-option -p -t "$lead" @lab_idle 1
      exit 0
    fi
    tmux set-option -p -t "$TMUX_PANE" @lab_idle 1
    if [ "$(tmux display-message -p -t "$TMUX_PANE" '#{window_id}')" = "$home" ]; then
      name=$(jq -r '.teammate_name // empty' <<<"$input")
      if [ -z "$name" ]; then
        transcript=$(jq -r '.transcript_path // empty' <<<"$input")
        name=$(head -n 40 "$transcript" 2>/dev/null | jq -r '.agentName // empty' 2>/dev/null | head -n 1)
      fi
      tmux break-pane -d -s "$TMUX_PANE" -n "${name:-teammate}"
    fi
    arrange
    ;;
  PreToolUse)
    if [ "$TMUX_PANE" = "$lead" ]; then
      tmux set-option -p -u -t "$lead" @lab_idle
      [ "$(jq -r '.tool_name' <<<"$input")" != Agent ] || arrange 1
      exit 0
    fi
    # A teammate that uses a tool is working. Most calls come from a teammate
    # that already has its slot, and change nothing.
    state=$(tmux display-message -p -t "$TMUX_PANE" '#{window_id} #{?@lab_idle,idle,working}')
    [ "$state" != "$home working" ] || exit 0
    tmux set-option -p -u -t "$TMUX_PANE" @lab_idle
    arrange
    ;;
  UserPromptSubmit)
    # Prints nothing: Claude Code adds the output of this hook to the prompt.
    [ "$TMUX_PANE" != "$lead" ] || tmux set-option -p -u -t "$lead" @lab_idle
    ;;
  SessionEnd)
    if [ "$TMUX_PANE" != "$lead" ]; then
      tmux set-option -p -t "$TMUX_PANE" @lab_idle 1
      arrange
      exit 0
    fi
    case "$(jq -r '.reason' <<<"$input")" in clear | resume) exit 0 ;; esac
    tmux kill-session -t "$lead"
    ;;
esac
exit 0
