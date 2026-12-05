#!/usr/bin/env bash
# Keeps the call that a teammate waits on, for the teammate-ask mod. The note
# holds a command, so only its owner reads it.
#   team-ask.sh keep <name>@<team> <json>   writes <dir>/<name>@<team>.ask
#   team-ask.sh take <lead session id> <name>   prints the note of <name> in the
#     lead's own team, which team-report.sh records in <dir>/<lead>/team
# The note is written to a temporary file and renamed, so a reader never gets
# half a note. With no team file or no note, take prints nothing and fails.
dir="/tmp/claude-lab-$(id -u)"
umask 077
case "${1:-}" in
  keep)
    mkdir -p "$dir" || exit 1
    tmp=$(mktemp "$dir/.ask.XXXXXX") || exit 1
    printf '%s' "$3" >"$tmp" && mv "$tmp" "$dir/$2.ask" || { rm -f "$tmp"; exit 1; }
    ;;
  take)
    team=$(cat "$dir/$2/team" 2>/dev/null) && [ -n "$team" ] || exit 1
    cat "$dir/$3@$team.ask" 2>/dev/null || exit 1
    ;;
  *)
    echo "usage: team-ask.sh keep <name>@<team> <json> | take <lead session id> <name>" >&2
    exit 2
    ;;
esac
