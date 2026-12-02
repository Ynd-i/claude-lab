#!/usr/bin/env bash
# Returns a teammate's report as the result of the Agent call that started it,
# the way an ordinary subagent returns one.
# - In a teammate, Stop receives the final answer and TeammateIdle receives the
#   teammate's name. Stop keeps the answer; TeammateIdle publishes it as
#   <dir>/<name>@<team>.report.
# - In the lead, PostToolUse on Agent waits for that file and returns its text
#   as the call's result. While it waits it holds
#   <dir>/<lead session>/<name>.waiting with its own pid. The same report also
#   reaches the lead as an idle notification. The teammate-report mod consumes
#   that notification when it finds the file, and removes the file.
dir="/tmp/claude-lab-$(id -u)"
input=$(cat)
field() { jq -r "$1 // empty" <<<"$input"; }
umask 077
mkdir -p "$dir"

case "$(field .hook_event_name)" in
  Stop)
    # agent_type is set in a teammate and absent in the lead.
    [ -n "$(field .agent_type)" ] || exit 0
    field .last_assistant_message >"$dir/$(field .session_id).answer"
    ;;
  TeammateIdle)
    answer="$dir/$(field .session_id).answer"
    [ -f "$answer" ] || exit 0
    # Publish only while a lead's hook waits for this teammate. The answer to a
    # follow-up reaches the lead as a message and needs no file.
    if compgen -G "$dir/*/$(field .teammate_name).waiting" >/dev/null; then
      mv "$answer" "$dir/$(field .teammate_name)@$(field .team_name).report"
    else
      rm -f "$answer"
    fi
    ;;
  PostToolUse)
    [ "$(field .tool_response.status)" = teammate_spawned ] || exit 0
    # run_in_background keeps its meaning: the report arrives later as a message.
    [ "$(field .tool_input.run_in_background)" != true ] || exit 0
    id=$(field .tool_response.agent_id)
    pane=$(field .tool_response.tmux_pane_id)
    report="$dir/$id.report"
    waiting="$dir/$(field .session_id)/$(field .tool_response.name).waiting"
    mkdir -p "${waiting%/*}"
    find "$dir" -type f -mtime +1 -delete 2>/dev/null
    rm -f "$report"
    echo $$ >"$waiting"
    trap 'rm -f "$waiting"' EXIT

    until [ -f "$report" ]; do
      if [ "$SECONDS" -ge 3300 ]; then
        gave_up="is still working after 55 minutes. Its report will arrive as a message."
      elif [ -n "${TMUX:-}" ] && [ -n "$pane" ] &&
        ! tmux display-message -p -t "$pane" '#{pane_id}' >/dev/null 2>&1; then
        gave_up="was closed before it reported."
      fi
      if [ -n "${gave_up:-}" ]; then
        jq -n --arg note "Teammate $id $gave_up" \
          '{hookSpecificOutput: {hookEventName: "PostToolUse", additionalContext: $note}}'
        exit 0
      fi
      sleep 1
    done

    # The notification with the same report is on its way. Give the mod up to
    # ten seconds to consume it before this result lets the turn go on.
    for _ in 1 2 3 4 5 6 7 8 9 10; do
      [ -f "$waiting" ] || break
      sleep 1
    done

    # The shape of a finished subagent's result, which is what Claude expects
    # from an Agent call.
    jq --rawfile report "$report" --argjson ms "$((SECONDS * 1000))" '
      ($report | rtrimstr("\n")) as $text
      | {hookSpecificOutput: {hookEventName: "PostToolUse", updatedToolOutput: {
          status: "completed",
          prompt: (.tool_input.prompt // ""),
          agentId: .tool_response.agent_id,
          agentType: (.tool_response.agent_type // "general-purpose"),
          content: [{type: "text", text: (if $text == "" then "(no final answer)" else $text end)}],
          totalToolUseCount: 0,
          totalDurationMs: $ms,
          totalTokens: 0,
          usage: {
            input_tokens: 0, output_tokens: 0,
            cache_creation_input_tokens: null, cache_read_input_tokens: null,
            server_tool_use: null, service_tier: null, cache_creation: null
          }
        }}}' <<<"$input"
    rm -f "$report"
    ;;
esac
exit 0
