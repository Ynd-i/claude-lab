#!/usr/bin/env bash
# Row 1: the user's own status line. Row 2: the lab row.
input=$(cat)

# Read here, not passed in by the launcher: a teammate is started by tmux and
# does not inherit the launcher's environment.
base=$(jq -r '.statusLine.command // empty' "$HOME/.claude/settings.json" 2>/dev/null)
if [ -n "$base" ]; then
  printf '%s' "$input" | bash -c "$base" 2>/dev/null
  printf '\n'
fi

# usage.sh reports how far the subscription's meter moved during a session. It
# reads this file: one line per change, "<time> <5-hour %> <7-day %>".
meter=$(printf '%s' "$input" | jq -r 'select(.session_id != null and .rate_limits != null)
  | "\(.session_id) \(.rate_limits.five_hour.used_percentage // "-") \(.rate_limits.seven_day.used_percentage // "-")"' 2>/dev/null)
if [ -n "$meter" ]; then
  notes="/tmp/claude-lab-$(id -u)"
  (umask 077 && mkdir -p "$notes")
  [ "$(tail -n 1 "$notes/${meter%% *}.meter" 2>/dev/null | cut -d' ' -f2-)" = "${meter#* }" ] ||
    echo "$(date +%s) ${meter#* }" >>"$notes/${meter%% *}.meter"
fi

# Every segment is optional; jq prints one line per field that is present.
# expires_at can be null, so the minutes are dropped rather than guessed.
segments=$(printf '%s' "$input" | jq -r '
  (.session_name // empty | select(. != "")),
  (if .prompt_cache.ttl then
     "cache \(.prompt_cache.ttl)" + (
       if .prompt_cache.expires_at then
         " \(((.prompt_cache.expires_at - now) / 60 | floor | if . < 0 then 0 else . end))m"
       else "" end)
   else empty end),
  (if .pr.number then
     "PR #\(.pr.number)" + (if .pr.review_state then " \(.pr.review_state)" else "" end)
   else empty end),
  (if .rate_limits.seven_day.used_percentage != null then
     "7d:\(.rate_limits.seven_day.used_percentage | round)%"
   else empty end)
' 2>/dev/null)

SEP='\033[2m | \033[0m'
printf '%b' '\033[35m\033[1mLAB\033[0m'
while IFS= read -r segment; do
  [ -n "$segment" ] && printf '%b%s' "$SEP" "$segment"
done <<< "$segments"
exit 0
