#!/usr/bin/env bash
# PreToolUse guard for lab sessions. A `tmux kill-*` with no -L or -S targets the
# tmux server the session runs in, which closes the layout and every teammate.
command=$(jq -r '.tool_input.command // empty')
if printf '%s' "$command" |
  grep -Eq '(^|[^[:alnum:]_/-])tmux([[:space:]]+-[^LS[:space:]][^[:space:]]*)*[[:space:]]+kill-(server|session|window|pane)'; then
  echo "Blocked: this session runs inside the claude-lab tmux layout. A tmux kill command without -L or -S would close the layout and every teammate. For tmux experiments use a separate server: tmux -L <name> ..." >&2
  exit 2
fi
