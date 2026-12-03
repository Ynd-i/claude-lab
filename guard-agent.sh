#!/usr/bin/env bash
# PreToolUse hook for claude-lab sessions: no agent runs on the 5-minute prompt
# cache. The one kind of agent that avoids it is a teammate, which a named Agent
# call from the lead starts: a separate Claude Code process whose requests count
# as a main conversation, cached for an hour on a subscription.
# - An Agent call from the lead always starts a teammate. Without a name it
#   would start an ordinary subagent, so the hook adds one. It also ends the
#   brief with how to report: the teammate's final answer reaches the lead in
#   its idle notification, and a report sent as a message as well would reach
#   the lead twice.
# - An Agent call from a teammate is refused: a teammate cannot start teammates.
# - A workflow is refused: its agents cannot be turned into teammates.
input=$(cat)
verdict=$(jq -r '
  if .tool_name == "Workflow" then "workflow"
  elif (.agent_type // .agent_id // "") != "" then "inside-agent"
  else "lead" end' <<<"$input")
rule="would run on the 5-minute prompt cache, which this session does not allow"
case "$verdict" in
  lead)
    # A missing name becomes the first three words of the call's description.
    # updatedInput replaces the whole input, so the other fields are kept.
    jq -c --arg ending "End with your result as your final answer. It is delivered to the caller automatically, so do not also send it as a message." '
      (.tool_input.description // .tool_input.subagent_type // ""
        | ascii_downcase | [scan("[a-z0-9]+")]
        | map(select(IN("a", "an", "and", "the", "of", "for", "in", "on", "to", "with") | not))
        | .[0:3] | join("-") | .[0:24]) as $slug
      | {hookSpecificOutput: {
          hookEventName: "PreToolUse",
          updatedInput: (.tool_input + {
            name: (if (.tool_input.name // "") != "" then .tool_input.name
              elif $slug == "" then "agent" else $slug end),
            prompt: ((.tool_input.prompt // "") + "\n\n" + $ending)
          })
        }}' <<<"$input"
    exit 0 ;;
  workflow)
    echo "Blocked: workflow agents $rule. Run the same plan with named teammates: one Agent call per agent the workflow would start, all in one message." >&2 ;;
  inside-agent)
    echo "Blocked: an agent started from here $rule. Do the work yourself, or end with a note that it needs another teammate." >&2 ;;
esac
exit 2
