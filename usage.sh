#!/usr/bin/env bash
# claude-lab usage [--watch [seconds]] [--save] [session]: what a lab session
# costs, and whether its agents stay on the 1-hour prompt cache.
# - One row per agent: the lead, each teammate, and each side agent (a forked
#   skill or another subagent that Claude Code started inside one of them).
# - The token columns come from the usage of each request in the transcripts.
#   A 5-minute cache write is what a lab session exists to avoid.
# - "idle>5m" counts the requests that came more than 5 minutes after the
#   agent's last one. "cold" counts those that wrote more to the cache than
#   they read: the cache had expired.
# - "units" weighs the tokens by the API's prices, in uncached input tokens:
#   1 for input, 1.25 and 2 for a 5-minute and a 1-hour cache write, 0.1 for a
#   cache read, 5 for output.
# - The meter is the subscription's 5-hour and 7-day usage, which statusline.sh
#   notes while the session runs.
# A headless teammate (the mod headless-teammates) has no team in its transcript.
# The mod notes it with `--teammate <lead session> <teammate session> <name>`, in
# <dir>/<lead session>/<teammate session>.headless, one file per teammate. This
# script is the only writer and the only reader of those notes.
# --save writes a record of the session that stands on its own: the report,
# every request, the meter over time and the calls that failed. The lead's
# SessionEnd hook (--hook) saves one for every lab session.
# Without a session, the newest lab session of the current folder is shown.
set -u
dir="/tmp/claude-lab-$(id -u)"
projects="${CLAUDE_CONFIG_DIR:-$HOME/.claude}/projects"
records="${CLAUDE_LAB_RECORDS:-${XDG_DATA_HOME:-$HOME/.local/share}/claude-lab/usage}"
lab="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
watch=0
mode=report
pick=
while [ $# -gt 0 ]; do
  case "$1" in
    --watch)
      watch=5
      if [[ "${2:-}" =~ ^[0-9]+$ ]]; then
        watch=$2
        shift
      fi
      ;;
    --save) mode=save ;;
    --hook) mode=hook ;;
    --teammate)
      (umask 077 && mkdir -p "$dir/$2" && printf '%s\n' "$4" >"$dir/$2/$3.headless")
      exit 0
      ;;
    -h | --help)
      sed -n '2,3p' "$0" | sed 's/^# //'
      exit 0
      ;;
    *) pick=$1 ;;
  esac
  shift
done

defs='
  def short: if . < 0 then "-\(-. | short)"
    elif . >= 1000000 then "\((. / 100000 | round) / 10)M"
    elif . >= 1000 then "\((. / 100 | round) / 10)k" else (. | round | tostring) end;
  def count($word): "\(.) \($word)\(if . == 1 then "" else "s" end)";
  def clock: strflocaltime("%H:%M");
  def sum(f): map(f) | add // 0;
  # One object per agent, the lead first and the others in the order they started.
  def agents: group_by(.agent) | map({
      agent: .[0].agent, model: last.model, requests: length, first: first.at, last: last.at,
      input: sum(.input), write5m: sum(.write5m), write1h: sum(.write1h), read: sum(.read),
      output: sum(.output), idle: (map(select((.gap // 0) > 300)) | length),
      cold: (map(select(.cold)) | length)})
    | map(select(.agent == "lead")) + (map(select(.agent != "lead")) | sort_by(.first));
  def units: .input + 1.25 * .write5m + 2 * .write1h + 0.1 * .read + 5 * .output;
'

# The first rows of a teammate's transcript carry its name and its team, and the
# team is named after the first 8 characters of the lead's session id.
team_of() { head -n 40 "$1" 2>/dev/null | jq -r '.teamName // empty' 2>/dev/null | head -n 1; }
lead_file() {
  local folder file team
  if [ -f "$pick" ]; then
    echo "$pick"
    return
  fi
  folder="$projects/$(printf '%s' "$PWD" | sed 's/[^A-Za-z0-9]/-/g')"
  if [ -n "$pick" ]; then
    ls "$folder/$pick"*.jsonl 2>/dev/null | head -n 1
    return
  fi
  while read -r file; do
    team=$(team_of "$file")
    if [ -n "$team" ]; then
      ls "$folder/${team#session-}"*.jsonl 2>/dev/null | head -n 1
      return
    fi
    [ ! -f "$dir/$(basename "$file" .jsonl).meter" ] || {
      echo "$file"
      return
    }
  done < <(ls -t "$folder"/*.jsonl 2>/dev/null)
}

# One JSON object per request of the transcript $2, for the agent $1. The usage
# of a request is on every row of its message, so the rows are grouped by
# message. "gap" is the seconds since the agent's request before it.
requests() {
  grep -h '"type":"assistant"' "$2" 2>/dev/null |
    jq -c 'select(.type == "assistant" and .message.usage.output_tokens != null
        and .message.model != "<synthetic>")
      | {id: .message.id, model: .message.model, usage: .message.usage,
         at: (.timestamp | sub("\\.[0-9]+Z$"; "Z") | fromdateiso8601)}' 2>/dev/null |
    jq -cs --arg agent "$1" '
      (group_by(.id) | map(last) | sort_by(.at)) as $all
      | range(0; $all | length) as $i | $all[$i] | .usage as $usage
      | {agent: $agent, at, model: (.model | sub("^claude-"; "")),
         input: ($usage.input_tokens // 0),
         write5m: ($usage | if .cache_creation then .cache_creation.ephemeral_5m_input_tokens // 0
           else .cache_creation_input_tokens // 0 end),
         write1h: ($usage.cache_creation.ephemeral_1h_input_tokens // 0),
         read: ($usage.cache_read_input_tokens // 0), output: ($usage.output_tokens // 0),
         gap: (if $i == 0 then null else .at - $all[$i - 1].at end)}
      | .cold = ((.gap // 0) > 300 and .write5m + .write1h > .read)'
}
# "<name> <transcript>" for each headless teammate of the lead $1, from the notes
# that --teammate wrote. A teammate that worked in a git worktree has its
# transcript in another project folder than the lead, so every project folder is
# searched. A note with no transcript gives no line: that teammate was stopped
# before its process existed. A lead that is resumed in a new process can give a
# name again, and the report groups its rows by name, so a name that occurs
# again gets a number: count-lines, count-lines.2.
headless_members() {
  local note name file
  for note in "$dir/$(basename "$1" .jsonl)"/*.headless; do
    [ -f "$note" ] || continue
    file=$(ls "$projects"/*/"$(basename "$note" .headless).jsonl" 2>/dev/null | head -n 1)
    read -r name <"$note"
    [ -z "$file" ] || echo "${name:-teammate} $file"
  done | awk '{ n = ++seen[$1]; if (n > 1) sub(/^[^ ]+/, $1 "." n); print }'
}
# "<agent> <transcript>" for the lead $1, its teammates and their side agents. A
# pane teammate is found by the team in its transcript, and a headless teammate
# by the notes of the lead.
members() {
  local folder team file name side n
  folder=$(dirname "$1")
  team="session-$(basename "$1" | cut -c1-8)"
  {
    echo "lead $1"
    awk -v team="\"teamName\":\"$team\"" 'FNR > 40 { nextfile } index($0, team) { print FILENAME; nextfile }' \
      "$folder"/*.jsonl | while read -r file; do
      name=$(head -n 40 "$file" | jq -r '.agentName // empty' 2>/dev/null | head -n 1)
      echo "${name:-teammate} $file"
    done
    headless_members "$1"
  } | while read -r name file; do
    echo "$name $file"
    n=0
    for side in "${file%.jsonl}"/subagents/*.jsonl; do
      [ -f "$side" ] || continue
      n=$((n + 1))
      echo "$name/side-$n $side"
    done
  done
}

# The report of the lead $1, from all its requests $2 (a JSON array).
report() {
  local id meter
  id=$(basename "$1" .jsonl)
  jq -r --arg id "${id:0:8}" "$defs"'
    agents as $agents
    | "Lab session \($id): the lead, \($agents | map(select(.agent | test("/side-") | not)) | length - 1 | count("teammate")) and \($agents | map(select(.agent | test("/side-"))) | length | count("side agent")), \(map(.at) | min | clock) to \(map(.at) | max | clock).\n"' <<<"$2"
  jq -r "$defs"'
    def cells: [.agent, .model, .requests, (.input | short), (.write5m | short), (.write1h | short),
      (.read | short), (.output | short), (units | short), .idle, .cold];
    agents as $agents
    | ["agent", "model", "requests", "input", "write-5m", "write-1h", "read", "output", "units", "idle>5m", "cold"],
      ($agents[] | cells),
      ({agent: "total", model: "-", requests: length, input: sum(.input), write5m: sum(.write5m),
        write1h: sum(.write1h), read: sum(.read), output: sum(.output),
        idle: ($agents | sum(.idle)), cold: ($agents | sum(.cold))} | cells)
    | @tsv' <<<"$2" | column -t -s "$(printf '\t')"
  jq -r "$defs"'
    agents as $agents
    | (map(select((.gap // 0) > 300 and .gap <= 3600 and (.cold | not)))) as $kept
    | ($kept | sum(.read) * 1.15) as $saved
    | (sum(.write1h) * 0.75) as $extra
    | "",
      (if sum(.write5m) == 0 then "Every cache write went to the 1-hour cache."
       else "5-minute cache writes: \(sum(.write5m) | short) tokens, by \($agents | map(select(.write5m > 0) | .agent) | join(", "))." end),
      (if ($agents | sum(.cold)) == 0 then "No agent came back to an expired cache."
       else "Came back to an expired cache: \($agents | map(select(.cold > 0) | "\(.agent) (\(.cold))") | join(", "))." end),
      "Against a 5-minute cache, by the API'"'"'s prices: \($kept | length | count("request")) came back after 5 to 60 idle minutes and read \($kept | sum(.read) | short) tokens that would have been written again (\($saved | short) units saved). The 1-hour writes cost \($extra | short) units more. Net \($saved - $extra | short) units."' <<<"$2"
  meter="$dir/$id.meter"
  [ ! -s "$meter" ] || paste -d' ' <(head -n 1 "$meter") <(tail -n 1 "$meter") | awk '{
    printf "Meter: 5-hour %s%% to %s%%, 7-day %s%% to %s%%.\n", $2, $5, $3, $6 }'
}

folder_of() { grep -m 1 -o '"cwd":"[^"]*"' "$1" | cut -d'"' -f4; }
# A record of the lead $1 that a reader with no other context can judge.
record() {
  local id rows
  id=$(basename "$1" .jsonl)
  rows=$2
  cat <<TEXT
# claude-lab usage record

- Session: $id
- Folder: $(folder_of "$1")
- Day: $(jq -r 'map(.at) | min | strflocaltime("%Y-%m-%d, times in UTC%z")' <<<"$rows")
- Claude Code $(grep -m 1 -o '"version":"[^"]*"' "$1" | cut -d'"' -f4), claude-lab $(git -C "$lab" rev-parse --short HEAD 2>/dev/null)
- This file holds figures only. It has no prompt text and no reply text.

## How to read this

claude-lab starts Claude Code so that every agent is a teammate: a separate
Claude Code process. On a Claude subscription, a main conversation keeps its
prompt cache for 1 hour and an ordinary subagent keeps it for 5 minutes. A
teammate counts as a main conversation. The purpose is that an agent which
waits longer than 5 minutes, for a script or for the lead, still reads its
context from the cache and does not pay to write it again.

- lead: the session the user talks to. A teammate has the name the lead gave it.
  "<agent>/side-<n>" is an ordinary subagent that Claude Code started inside
  that agent, such as a forked skill. It runs on the 5-minute cache.
- input, write5m, write1h, read, output: tokens. write5m and write1h are cache
  writes to the 5-minute and the 1-hour cache. read is tokens read from the cache.
- units: input + 1.25 x write5m + 2 x write1h + 0.1 x read + 5 x output. These are
  the API's relative prices. A subscription's meter may weigh them differently.
- gap: seconds since the same agent's request before this one.
- idle>5m: requests with a gap over 300 seconds. cold: those that wrote more to
  the cache than they read, so the cache had expired. A cold request after a gap
  under 3,600 seconds means the 1-hour cache did not hold.
- The line "Against a 5-minute cache" estimates what the 1-hour cache was worth:
  the tokens that a request read after 5 to 60 idle minutes would each have cost
  1.25 units to write again, not 0.1 to read. Each 1-hour write costs 0.75 units
  more than a 5-minute write. A net below zero means the session had too few
  long waits for the 1-hour cache to pay.
- Not measured here: a teammate starts with more context than a subagent, and
  each report starts a turn in the lead. Compare the units of a lead and its
  teammates with a run of the same task in plain Claude Code to see that cost.

## Summary

\`\`\`text
$(report "$1" "$rows")
\`\`\`

## Requests

One row per request, oldest first, tab-separated.

\`\`\`tsv
$(jq -r '["time", "agent", "model", "input", "write5m", "write1h", "read", "output", "gap", "cold"],
  (sort_by(.at)[] | [(.at | strflocaltime("%H:%M:%S")), .agent, .model, .input, .write5m, .write1h,
    .read, .output, (.gap // ""), (if .cold then "cold" else "" end)]) | @tsv' <<<"$rows")
\`\`\`

## Meter

The subscription's usage in percent, one row per change.

\`\`\`tsv
$(printf 'time\t5-hour\t7-day\n'
  [ ! -s "$dir/$id.meter" ] || jq -rR 'split(" ") | [(.[0] | tonumber | strflocaltime("%H:%M:%S")), .[1], .[2]] | @tsv' "$dir/$id.meter")
\`\`\`

## Failed and refused calls

Tool calls that Claude Code or a lab hook refused, with the first 200
characters of the reason.

\`\`\`tsv
$(printf 'time\tagent\treason\n'
  members "$1" | while read -r name file; do
    grep -h '"is_error":true' "$file" 2>/dev/null | jq -r --arg agent "$name" '
      select(.type == "user") | .timestamp as $at | .message.content | arrays | .[]
      | select(.type == "tool_result" and .is_error == true)
      | (.content | if type == "array" then map(.text // "") | join(" ") else tostring end) as $text
      | select($text | test("Failed to create teammate pane|Blocked: |spawn denied"))
      | [($at | sub("\\.[0-9]+Z$"; "Z") | fromdateiso8601 | strflocaltime("%H:%M:%S")), $agent,
         ($text | gsub("\\s+"; " ") | .[0:200])] | @tsv' 2>/dev/null
  done)
\`\`\`
TEXT
}

if [ "$mode" = hook ]; then
  # SessionEnd in the lead: save the record once the teammates have ended and
  # their transcripts are complete. Claude Code gives the hook little time, so
  # the work runs detached. Saving again replaces the record.
  input=$(cat)
  [ "$(jq -r '.hook_event_name' <<<"$input")" = SessionEnd ] || exit 0
  lead=$(jq -r '.transcript_path // empty' <<<"$input")
  [ -f "$lead" ] && [ -z "$(team_of "$lead")" ] || exit 0
  nohup bash -c 'sleep 3; bash "$0" --save "$1"' "$0" "$lead" >/dev/null 2>&1 &
  exit 0
fi
lead=$(lead_file)
if [ -z "$lead" ]; then
  echo "No lab session found for $PWD." >&2
  exit 1
fi
all() { members "$lead" | while read -r name file; do requests "$name" "$file"; done | jq -cs .; }

if [ "$mode" = save ]; then
  rows=$(all)
  [ "$(jq 'length' <<<"$rows")" -gt 0 ] || exit 0
  mkdir -p "$records"
  project=$(basename "$(folder_of "$lead")" | sed 's/[^A-Za-z0-9._-]/-/g')
  file="$records/$(jq -r 'map(.at) | min | strflocaltime("%Y%m%d-%H%M")' <<<"$rows")-${project:-session}-$(basename "$lead" .jsonl | cut -c1-8).md"
  record "$lead" "$rows" >"$file"
  # The newest 200 records are kept.
  ls -t "$records"/*.md | tail -n +201 | while read -r old; do rm -f "$old"; done
  echo "$file"
  exit 0
fi
while [ "$watch" -gt 0 ]; do
  printf '\033[H\033[J%s\n\nEvery %ss. Ctrl-C stops.\n' "$(report "$lead" "$(all)" 2>&1)" "$watch"
  sleep "$watch"
done
report "$lead" "$(all)"
