#!/usr/bin/env bash
# Keeps a teammate's full report for the lead. The report reaches the lead as an
# idle notification, and Claude Code cuts the report in it at 4,000 characters.
# The teammate-report mod sends the report kept here in place of a cut one.
# - Stop receives the final answer and keeps it, in every session: a teammate's
#   hook input does not say that it is one. A turn that ends with background
#   work or a scheduled wakeup still to come is not the last, and keeps nothing:
#   the mod stops a teammate only when it finds a report.
# - TeammateIdle fires only in a teammate and receives its name. It publishes
#   the answer as <dir>/<name>@<team>.report.
# - In the lead, PostToolUse on Agent records the team's name as
#   <dir>/<lead session>/team. The mod knows the lead's session and the
#   teammate's name, and finds the report through that file. The hook also
#   files the note of a worktree that guard-agent.sh made for the call under
#   the teammate's name, where team-worktree.sh looks for it.
dir="/tmp/claude-lab-$(id -u)"
input=$(cat)
field() { jq -r "$1 // empty" <<<"$input"; }
umask 077
mkdir -p "$dir"

case "$(field .hook_event_name)" in
  Stop)
    answer="$dir/$(field .session_id).answer"
    if [ "$(jq '[.background_tasks[]?, .session_crons[]?] | length' <<<"$input")" != 0 ]; then
      rm -f "$answer"
      exit 0
    fi
    printf '%s' "$(field .last_assistant_message)" >"$answer"
    ;;
  TeammateIdle)
    answer="$dir/$(field .session_id).answer"
    [ -f "$answer" ] || exit 0
    mv "$answer" "$dir/$(field .teammate_name)@$(field .team_name).report"
    ;;
  PostToolUse)
    [ "$(field .tool_response.status)" = teammate_spawned ] || exit 0
    id=$(field .tool_response.agent_id)
    mkdir -p "$dir/$(field .session_id)"
    echo "${id#*@}" >"$dir/$(field .session_id)/team"
    note="$dir/$(field .session_id)/$(field .tool_use_id).worktree"
    [ ! -f "$note" ] || mv "$note" "$dir/$id.worktree"
    find "$dir" -type f -mtime +1 -delete 2>/dev/null
    ;;
esac
exit 0
