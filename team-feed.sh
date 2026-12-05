#!/usr/bin/env bash
# The stdin of a headless teammate. The headless-teammates mod cannot write to
# a process that it has started, so the process reads a file, the inbox, that
# the mod appends to. This script pipes `tail -f` of the inbox into the process.
#
#   team-feed.sh <inbox> <lead pid> <command> [argument...]
#
# The script ends when the command ends, with the command's exit code, and it
# removes the inbox. A lead that is gone can no longer end the command, and the
# command would wait for input forever. So a watcher ends the `tail` once the
# lead is gone: the command reads the end of its input and ends by itself.
# `tail` and `pkill` have their full paths, because a shim named `tail` can
# stand first on the PATH, and `pkill -x tail` would miss it.
inbox=$1 lead=$2
shift 2

# A lead that cannot be seen now gets no watcher, which would end the `tail`
# before the command has read its brief.
watch=
if kill -0 "$lead" 2>/dev/null; then
  (
    while kill -0 "$lead" 2>/dev/null; do /bin/sleep 2; done
    /usr/bin/pkill -P $$ -x tail
  ) </dev/null >/dev/null 2>&1 &
  watch=$!
fi

/usr/bin/tail -n +1 -f "$inbox" | {
  "$@"
  code=$?
  /usr/bin/pkill -P $$ -x tail
  exit "$code"
}
code=$?

# Waiting for the watcher keeps bash from printing that it was terminated.
[ -z "$watch" ] || { kill "$watch" && wait "$watch"; } 2>/dev/null
/bin/rm -f "$inbox"
exit "$code"
