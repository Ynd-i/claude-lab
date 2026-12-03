#!/usr/bin/env bash
# claude-lab usage [--watch [seconds]] [session]: what a lab session costs, and
# whether its agents stay on the 1-hour prompt cache.
# - One row per agent: the lead, each teammate, and each side agent (a forked
#   skill or another subagent that Claude Code started inside one of them).
# - The token columns come from the usage of each request in the transcripts.
#   A 5-minute cache write is what a lab session exists to avoid.
# - "idle>5m" counts the requests that came more than 5 minutes after the
#   agent's last one. "cold" counts those that wrote the cache again and read
#   less than they wrote: the cache had expired.
# - "units" weighs the tokens by the API's prices, in uncached input tokens:
#   1 for input, 1.25 and 2 for a 5-minute and a 1-hour cache write, 0.1 for a
#   cache read, 5 for output.
# - The meter lines are the subscription's 5-hour and 7-day usage, which
#   statusline.sh notes while the session runs.
# Without a session id, the newest lab session of the current folder is shown.
set -u
dir="/tmp/claude-lab-$(id -u)"
projects="${CLAUDE_CONFIG_DIR:-$HOME/.claude}/projects"
watch=0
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
    -h | --help)
      sed -n '2,3p' "$0" | sed 's/^# //'
      exit 0
      ;;
    *) pick=$1 ;;
  esac
  shift
done
folder="$projects/$(printf '%s' "$PWD" | sed 's/[^A-Za-z0-9]/-/g')"

# The first rows of a teammate's transcript carry its name and its team, and the
# team is named after the first 8 characters of the lead's session id.
team_of() { head -n 40 "$1" 2>/dev/null | jq -r '.teamName // empty' 2>/dev/null | head -n 1; }
lead_file() {
  local file team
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

# One JSON object for the transcript $2, labelled $1. A request's usage is on
# every row of its message, so the rows are grouped by message.
stats() {
  grep -h '"type":"assistant"' "$2" 2>/dev/null |
    jq -c 'select(.type == "assistant" and .message.usage.output_tokens != null
        and .message.model != "<synthetic>")
      | {id: .message.id, model: .message.model, usage: .message.usage,
         at: (.timestamp | sub("\\.[0-9]+Z$"; "Z") | fromdateiso8601)}' 2>/dev/null |
    jq -cs --arg label "$1" '
      (group_by(.id) | map(last) | sort_by(.at)) as $requests
      | [range(1; $requests | length) as $i
          | select($requests[$i].at - $requests[$i - 1].at > 300) | $requests[$i].usage] as $after_idle
      | {
          label: $label,
          model: ($requests | last | .model // "-" | sub("^claude-"; "")),
          requests: ($requests | length),
          first: ($requests | first | .at), last: ($requests | last | .at),
          input: ($requests | map(.usage.input_tokens // 0) | add // 0),
          write5m: ($requests | map(.usage | if .cache_creation then
            .cache_creation.ephemeral_5m_input_tokens // 0 else .cache_creation_input_tokens // 0 end) | add // 0),
          write1h: ($requests | map(.usage.cache_creation.ephemeral_1h_input_tokens // 0) | add // 0),
          read: ($requests | map(.usage.cache_read_input_tokens // 0) | add // 0),
          output: ($requests | map(.usage.output_tokens // 0) | add // 0),
          idle: ($after_idle | length),
          cold: ($after_idle | map(select((.cache_creation_input_tokens // 0)
            > (.cache_read_input_tokens // 0))) | length)
        }'
}

report() {
  local lead id team file side rows meter
  lead=$(lead_file)
  if [ -z "$lead" ]; then
    echo "No lab session found for $PWD." >&2
    return 1
  fi
  id=$(basename "$lead" .jsonl)
  team="session-${id:0:8}"
  rows=$({
    stats lead "$lead"
    for side in "${lead%.jsonl}"/subagents/*.jsonl; do
      [ ! -f "$side" ] || stats "lead/side" "$side"
    done
    awk -v team="\"teamName\":\"$team\"" 'FNR > 40 { nextfile } index($0, team) { print FILENAME; nextfile }' \
      "$folder"/*.jsonl | while read -r file; do
      name=$(head -n 40 "$file" | jq -r '.agentName // empty' 2>/dev/null | head -n 1)
      stats "${name:-teammate}" "$file"
      for side in "${file%.jsonl}"/subagents/*.jsonl; do
        [ ! -f "$side" ] || stats "${name:-teammate}/side" "$side"
      done
    done
  } | jq -cs 'map(select(.requests > 0)) | .[0:1] + (.[1:] | sort_by(.first))')

  jq -r --arg id "${id:0:8}" '
    def short: if . >= 1000000 then "\((. / 100000 | round) / 10)M"
      elif . >= 1000 then "\((. / 100 | round) / 10)k" else tostring end;
    def count($word): "\(.) \($word)\(if . == 1 then "" else "s" end)";
    def units: .input + 1.25 * .write5m + 2 * .write1h + 0.1 * .read + 5 * .output | round;
    def cells: [.label, .model, .requests, (.input | short), (.write5m | short), (.write1h | short),
      (.read | short), (.output | short), (units | short), .idle, .cold];
    (map(select(.label | test("/side$") | not)) | length - 1) as $teammates
    | (map(select(.label | test("/side$"))) | length) as $sides
    | ({label: "total", model: "-",
        requests: (map(.requests) | add), input: (map(.input) | add), write5m: (map(.write5m) | add),
        write1h: (map(.write1h) | add), read: (map(.read) | add), output: (map(.output) | add),
        idle: (map(.idle) | add), cold: (map(.cold) | add)}) as $total
    | "Lab session \($id): the lead, \($teammates | count("teammate")) and \($sides | count("side agent")), \(map(.first) | min | strflocaltime("%H:%M")) to \(map(.last) | max | strflocaltime("%H:%M")).",
      "",
      (["agent", "model", "requests", "input", "write-5m", "write-1h", "read", "output", "units", "idle>5m", "cold"],
        (.[] | cells), ($total | cells) | @tsv),
      "",
      (if $total.write5m == 0 then "Every cache write went to the 1-hour cache."
       else "5-minute cache writes: \($total.write5m | short) tokens, by \(map(select(.write5m > 0) | .label) | join(", "))." end),
      (if $total.cold == 0 then "No agent came back to an expired cache."
       else "Came back to an expired cache: \(map(select(.cold > 0) | "\(.label) (\(.cold))") | join(", "))." end)
  ' <<<"$rows" | awk -F'\t' 'NF > 1 { table = table $0 "\n"; next } table != "" { printf "%s", table | "column -t -s \"\t\""; close("column -t -s \"\t\""); table = "" } { print }'

  meter="$dir/$id.meter"
  [ ! -s "$meter" ] || paste -d' ' <(head -n 1 "$meter") <(tail -n 1 "$meter") | awk '{
    printf "Meter: 5-hour %s%% to %s%%, 7-day %s%% to %s%%.\n", $1, $3, $2, $4 }'
}

if [ "$watch" -gt 0 ]; then
  while :; do
    out=$(report 2>&1)
    printf '\033[H\033[J%s\n\nEvery %ss. Ctrl-C stops.\n' "$out" "$watch"
    sleep "$watch"
  done
fi
report
