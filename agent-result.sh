#!/usr/bin/env bash
# Returns a teammate's report as the result of the Agent call that started it,
# the way an ordinary subagent returns one.
# - Stop receives the final answer and keeps it, with the turn's tool count and
#   usage, in every session: a teammate's hook input does not say that it is
#   one. TeammateIdle fires only in a teammate and receives its name. It
#   publishes the answer as <dir>/<name>@<team>.report.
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
    # The turn's tool calls and its last request's usage go with the answer:
    # a result that reports no tool calls reads as a teammate that did no work.
    # The turn starts at the last prompt in the transcript's tail.
    transcript=$(field .transcript_path)
    [ -f "$transcript" ] || transcript=/dev/null
    jq -n --rawfile text <(field .last_assistant_message) \
      --slurpfile rows <(tail -n 2000 "$transcript") '
      def prompt: .type == "user" and (.isMeta | not)
        and (.message.content | if type == "array" then all(.[]; .type != "tool_result") else true end);
      ([range($rows | length) as $i | select($rows[$i] | prompt) | $i] | last // 0) as $start
      | [$rows[$start:][] | select(.type == "assistant")] as $replies
      | {
          text: ($text | rtrimstr("\n")),
          toolUses: ([$replies[].message.content[]? | select(.type == "tool_use")] | length),
          usage: ($replies | last | .message.usage // {})
        }' >"$dir/$(field .session_id).answer"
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
    jq --slurpfile report "$report" --argjson ms "$((SECONDS * 1000))" '
      $report[0] as $r
      | ($r.usage | with_entries(select(.value != null))) as $u
      | {hookSpecificOutput: {hookEventName: "PostToolUse", updatedToolOutput: {
          status: "completed",
          prompt: (.tool_input.prompt // ""),
          agentId: .tool_response.agent_id,
          agentType: (.tool_response.agent_type // "general-purpose"),
          content: [{type: "text", text: (if $r.text == "" then "(no final answer)" else $r.text end)}],
          totalToolUseCount: $r.toolUses,
          totalDurationMs: $ms,
          totalTokens: ([$u.input_tokens, $u.cache_creation_input_tokens,
            $u.cache_read_input_tokens, $u.output_tokens] | map(. // 0) | add),
          usage: ({
            input_tokens: 0, output_tokens: 0,
            cache_creation_input_tokens: null, cache_read_input_tokens: null,
            server_tool_use: null, service_tier: null, cache_creation: null
          } + ($u | {input_tokens, output_tokens, cache_creation_input_tokens,
            cache_read_input_tokens, service_tier, cache_creation}
            | with_entries(select(.value != null))))
        }}}' <<<"$input"
    rm -f "$report"
    ;;
esac
exit 0
