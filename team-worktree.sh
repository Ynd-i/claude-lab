#!/usr/bin/env bash
# Git worktrees for teammates. Claude Code gives a teammate no isolation of its
# own, so guard-agent.sh makes the worktree for an Agent call that asks for one.
# A worktree is a full checkout, so each one is destroyed as soon as it is safe:
# - when its teammate ends (SessionEnd in the teammate);
# - when the lead ends (SessionEnd in the lead), with every worktree it owns;
# - at the next launch, for a lead that ended without its hook (sweep).
# Destroying never loses work: uncommitted changes are first committed on the
# teammate's branch, and the branch stays unless the lead's checkout has it all.
#
# A worktree is <repo>/.claude/lab-worktrees/<owner>/<name>.<id> on the branch
# lab/<name>.<id>. <owner> is the pid of the lead's claude process, which the
# launcher exports as CLAUDE_LAB_PID. guard-agent.sh notes the folder as
# <dir>/<lead session>/<tool use id>.worktree, and team-report.sh moves the note
# to <dir>/<teammate>@<team>.worktree when the teammate has its name.
dir="/tmp/claude-lab-$(id -u)"

worktrees_of() { git -C "$1" rev-parse --show-toplevel 2>/dev/null | sed 's|$|/.claude/lab-worktrees|'; }

create() {
  local base path
  base=$(worktrees_of "$1")
  [ -n "$base" ] || return 1
  mkdir -p "$base/${CLAUDE_LAB_PID:?}"
  [ -f "$base/.gitignore" ] || echo '*' >"$base/.gitignore"
  path=$(mktemp -d "$base/$CLAUDE_LAB_PID/$2.XXXXXX") || return 1
  if ! git -C "$1" worktree add -q -b "lab/${path##*/}" "$path" HEAD >&2; then
    rmdir "$path"
    return 1
  fi
  echo "$path"
}

destroy() {
  local path=$1 repo branch
  repo=$(git -C "$path" rev-parse --path-format=absolute --git-common-dir 2>/dev/null) || return 0
  repo=${repo%/.git}
  branch=$(git -C "$path" branch --show-current)
  if [ -n "$(git -C "$path" status --porcelain)" ]; then
    # The project's commit hooks are skipped: a hook that fails here would
    # leave the work only in a folder that is about to go.
    git -C "$path" add -A &&
      git -C "$path" commit -q --no-verify -m "wip: work that the teammate left uncommitted"
  fi
  [ -z "$(git -C "$path" status --porcelain)" ] || return 1
  git -C "$repo" worktree remove --force "$path" || return 1
  [ -z "$branch" ] || ! git -C "$repo" merge-base --is-ancestor "$branch" HEAD ||
    git -C "$repo" branch -q -D "$branch"
}

destroy_owner() {
  local owned="$1/$2" path
  [ -d "$owned" ] || return 0
  for path in "$owned"/*/; do
    [ -d "$path" ] && destroy "${path%/}"
  done
  rmdir "$owned" 2>/dev/null
}

case "${1:-hook}" in
  create) create "$2" "$3" ;;
  destroy) destroy "$2" ;;
  destroy-owner) destroy_owner "$2" "$3" ;;
  sweep)
    base=$(worktrees_of "$2")
    for owned in "$base"/*/; do
      [ -d "$owned" ] || continue
      owner=$(basename "$owned")
      kill -0 "$owner" 2>/dev/null || destroy_owner "$base" "$owner"
    done
    ;;
  hook)
    input=$(cat)
    field() { jq -r "$1 // empty" <<<"$input"; }
    [ "$(field .hook_event_name)" = SessionEnd ] || exit 0
    case "$(field .reason)" in clear | resume) exit 0 ;; esac
    # Claude Code gives a SessionEnd hook little time, and the lead's tmux
    # session closes under it, so the work runs detached.
    teammate=$(head -n 40 "$(field .transcript_path)" 2>/dev/null |
      jq -r 'select(.agentName != null) | "\(.agentName)@\(.teamName)"' 2>/dev/null | head -n 1)
    if [ -n "$teammate" ]; then
      note="$dir/$teammate.worktree"
      [ -f "$note" ] || exit 0
      path=$(cat "$note")
      rm -f "$note"
      nohup bash "$0" destroy "$path" >/dev/null 2>&1 &
    elif [ -n "${CLAUDE_LAB_PID:-}" ]; then
      base=$(worktrees_of "$(field .cwd)")
      [ -n "$base" ] || exit 0
      nohup bash "$0" destroy-owner "$base" "$CLAUDE_LAB_PID" >/dev/null 2>&1 &
    fi
    ;;
esac
