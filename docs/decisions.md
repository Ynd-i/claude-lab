# Design decisions

Each section gives a decision, the reason for it, and the measurement behind it. The measurements come from Claude Code 2.1.333 and 2.1.334 on a Claude subscription, with Haiku as the model. The cache figures are read from `usage.cache_creation` in the session transcripts.

## Agents run as teammates in separate processes

A subscription caches the prompt of a main conversation for 1 hour. The requests of an ordinary subagent fall outside that bucket and get 5 minutes. In one run, three subagents each wrote 23,000 to 25,000 tokens to the 5-minute cache and none to the 1-hour cache. On the same request, three teammates in tmux panes each wrote 22,000 to 37,000 tokens to the 1-hour cache and none to the 5-minute cache.

The `teammateMode` setting is `tmux`, because an in-process teammate also gets 5 minutes.

The setting `subagentPromptCacheTtl: "1h"` was tried and removed. The setting moves a subagent's cache writes to the 1-hour cache. Claude Code's documentation says that the API bills 1-hour cache writes at a higher rate when you choose the lifetime yourself. A main conversation gets the 1-hour cache by default on a subscription.

## A hook turns every `Agent` call into a teammate

Claude often calls `Agent` without a `name`, and an unnamed call starts an ordinary subagent. `guard-agent.sh` returns `updatedInput` with a name added, so Claude Code starts a teammate. Claude Code makes a repeated name unique.

A teammate cannot start teammates. Before the guard, an `Agent` call from a teammate started a subagent that wrote 21,092 tokens to the 5-minute cache. The guard refuses an `Agent` call from a teammate, and it refuses workflows.

The hook keeps the other fields of the call. A teammate that a Haiku lead started with `model: "sonnet"` ran on Sonnet. A call with `isolation: "worktree"` starts no teammate: Claude Code starts an ordinary subagent, and the `teammates-only` mod refuses it.

## A mod refuses every other agent

`guard-agent.sh` sees only the `Agent` and `Workflow` tool calls. A command fork such as `/fork` starts a subagent without a tool call. The `teammates-only` mod hooks `agent.spawn`, which fires for each agent that Claude Code starts, and refuses each agent that is not a teammate. In a lab session with the mod, `/fork` answered "The teammates-only plugin declined the fork".

The mod cannot turn a subagent into a teammate. `agent.spawn` pins the `name` field, and a teammate starts only from a named call. A `tool.call` hook can answer an `Agent` call itself, and `$.agent.spawn` with a `name` starts a pane teammate. A prototype did both, but Claude Code skipped the hook after 10 seconds with "ran past its 10s budget". A teammate often takes longer than that to report. The name therefore comes from the `PreToolUse` hook.

A forked skill starts its agent without `agent.spawn`, so the mod cannot refuse it.

## An `Agent` call returns at once and the report arrives as a message

Claude Code tells the lead about a finished teammate with an idle notification that carries the final answer. Plain Claude Code 2.1.334 reports a subagent the same way: its `Agent` tool says that subagents run in the background and that a notification follows.

An earlier version held each `Agent` call in a `PostToolUse` hook until the teammate finished, and returned the answer as the call's result. The reason was that each notification starts a new turn in the lead, so the lead answered once per teammate. The hold was removed for three reasons:

- A lead could not ask for a background call. The `Agent` tool has no `run_in_background` parameter. A model can still write the parameter, but Claude Code drops it before the `PreToolUse` and `PostToolUse` hooks run, and writes the call to the transcript only after those hooks finish. The hold was therefore on every call, and a held lead cannot work while its teammates run.
- The hold returned a result in the shape of a finished subagent's result, which Claude Code does not document.
- A hook input without an expected field left the call waiting for 55 minutes. This happened once, for a teammate that was started without `subagent_type`.

`dispatch.md` tells the lead to answer an arrival with one line while it waits for more reports.

## A report arrives in full

An idle notification cuts a report at 4,000 characters. A 700-line answer of about 6,300 characters arrived cut after line 443.

The `Stop` hook keeps the final answer in every session, because the hook input of a teammate does not always say that it is one. The `TeammateIdle` hook publishes the answer under the teammate's name. The `teammate-report` mod replaces a notification that lacks part of the report with the published report. The same answer then arrived whole. A notification that has the whole report passes unchanged.

The replacement is plain text, because the notification cannot carry the report. A rewrite with the full report in the `result` field reached the lead cut at the same place. A rewrite with the report in a second field reached the lead without that field.

## A finished teammate is hidden, not stopped

A stopped teammate loses its context and its cache. `team-panes.sh` moves the pane of a finished teammate to a background tmux window with `break-pane`. On the teammate's next tool call, `join-pane` brings the pane back. The teammates end when the lead exits.

The hook compares the tmux server pid in `$TMUX` with the pid of the running server. Without that check, the exit hook of an old lead closed a new layout that reused the socket after a `kill-server`.

## Dispatch is the default for independent pieces

A first wording left the choice to Claude, and Claude did the work itself in two runs. The rule in `dispatch.md` now makes dispatch the default for two or more independent pieces. Claude dispatched three separate investigations in three of three runs. A single-pass check of three files stayed in the lead in four of four runs.

An earlier wording capped a dispatch at three teammates. The cap was removed, and the prompt now says that a skill's own rules on agents win over the defaults. A request for a workflow with 10 workers started 10 teammates.

## The lead's window has room for one more teammate

Claude Code makes a teammate by splitting a pane of the lead's window. When no pane can be split, the `Agent` call fails with "no space for new pane". In a window of 120 columns and 24 rows, tmux refused 10 of 27 calls, and the lead did not always retry.

Before the lead starts a teammate, `team-panes.sh` moves the oldest teammates to background windows until one more fits. The window's room is the number of teammates that fit with 3 rows each, the least that tmux can split again. A teammate in a background window keeps working, and it returns when the window has room. With the hook, 14 of 14 calls in one message started a teammate. Six teammates were visible with 3 rows each, and eight worked in background windows.

## A guard blocks `tmux kill-*` on the layout's own server

A teammate ran a bare `tmux kill-server` during a test and closed the whole layout. `guard-tmux.sh` blocks a `tmux kill-*` command that has no `-L` or `-S`.

## The layout uses fullscreen rendering

The classic renderer prints its header again on each terminal resize, and tmux keeps every copy in the scrollback. `claude-lab ui` sets `CLAUDE_CODE_NO_FLICKER=1`. With that variable set, the scrollback stayed at 0 lines across four resizes.

## Agent view is off in lab sessions

With agent view on, the left arrow on an empty prompt moves the session to Claude Code's background service. A session there no longer runs in its tmux pane, so the pane hooks stop applying to it. The launcher sets `disableAgentView`.

## The command is `/run-block`, not `/run`

Claude Code ships a command named `run`. `claude plugin validate` refuses a mod that registers that name.

## Token cost of a teammate

For the same audit task, a subagent cost 72,553 weighted units and a teammate cost 80,866. One unit is the price of one uncached input token. The weights were 2 for a 1-hour cache write, 1.25 for a 5-minute cache write, 0.1 for a cache read, and 5 for output.
