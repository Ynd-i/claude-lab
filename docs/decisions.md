# Design decisions

Each section gives a decision, the reason for it, and the measurement behind it. The measurements come from Claude Code 2.1.333 and 2.1.334 on a Claude subscription, with Haiku as the model. The cache figures are read from `usage.cache_creation` in the session transcripts.

## Agents run as teammates in separate processes

A subscription caches the prompt of a main conversation for 1 hour. The requests of an ordinary subagent fall outside that bucket and get 5 minutes. In one run, three subagents each wrote 23,000 to 25,000 tokens to the 5-minute cache and none to the 1-hour cache. On the same request, three teammates in tmux panes each wrote 22,000 to 37,000 tokens to the 1-hour cache and none to the 5-minute cache.

The `teammateMode` setting is `tmux`, because an in-process teammate also gets 5 minutes.

The setting `subagentPromptCacheTtl: "1h"` was tried and removed. The setting moves a subagent's cache writes to the 1-hour cache. Claude Code's documentation says that the API bills 1-hour cache writes at a higher rate when you choose the lifetime yourself. A main conversation gets the 1-hour cache by default on a subscription.

## A hook turns every `Agent` call into a teammate

Claude often calls `Agent` without a `name`, and an unnamed call starts an ordinary subagent. `guard-agent.sh` returns `updatedInput` with a name added, so Claude Code starts a teammate. Claude Code makes a repeated name unique.

A teammate cannot start teammates. Before the guard, an `Agent` call from a teammate started a subagent that wrote 21,092 tokens to the 5-minute cache. The guard refuses an `Agent` call from a teammate, and it refuses workflows.

## A mod refuses every other agent

`guard-agent.sh` sees only the `Agent` and `Workflow` tool calls. A command fork such as `/fork` starts a subagent without a tool call. The `teammates-only` mod hooks `agent.spawn`, which fires for each agent that Claude Code starts, and refuses each agent that is not a teammate. In a lab session with the mod, `/fork` answered "The teammates-only plugin declined the fork".

The mod cannot turn a subagent into a teammate. `agent.spawn` pins the `name` field, and a teammate starts only from a named call. A `tool.call` hook can answer an `Agent` call itself, and `$.agent.spawn` with a `name` starts a pane teammate. A prototype did both, but Claude Code skipped the hook after 10 seconds with "ran past its 10s budget". A teammate often takes longer than that to report. The name therefore comes from the `PreToolUse` hook, and the result comes from the `PostToolUse` hook, which has a 3,600-second timeout.

A forked skill starts its agent without `agent.spawn`, so the mod cannot refuse it.

## The teammate's answer is the result of the `Agent` call

Claude Code tells the lead about a finished teammate with an idle notification. Each notification starts a new turn in the lead, so the lead answered once per teammate. `agent-result.sh` holds the `Agent` call until the teammate's `Stop` hook has saved the final answer. Then the hook returns that answer with `updatedToolOutput`, in the shape of a finished subagent's result.

Calls in one message still start together. A probe held each result for 25 seconds, and all three teammates started within 2 seconds.

The idle notification still arrives. The `teammate-report` mod consumes it in a `session.receive` hook while the lead's hook waits. The mod does not consume the answer to a later follow-up.

An idle notification cuts a report at 4,000 characters. The saved final answer is not cut.

Every call waits. The `Agent` tool of Claude Code 2.1.334 has no `run_in_background` parameter, in a plain session and in an agent-teams session. A model can still write the parameter. Claude Code drops it before the `PreToolUse` and `PostToolUse` hooks run, and writes the call to the transcript only after those hooks finish. The hooks therefore cannot tell a call that asks for the background from any other call. An earlier check on `tool_input.run_in_background` never matched and was removed.

The result also gives the teammate's tool calls for the turn and the token usage of its last request. The `Stop` hook reads both from the tail of the teammate's transcript. With `tool_uses: 0` in the result, the lead called a correct report unverified, because the teammate seemed to have read nothing.

The `Stop` hook keeps the final answer in every session. The hook input of a teammate that was started without `subagent_type` has no `agent_type` field. An earlier check on that field skipped the answer of such a teammate, and the lead's `Agent` call waited for 55 minutes. Without the check, the same call returned after 8 seconds.

## A report that no call waits for arrives in full

The answer to a follow-up reaches the lead only as an idle notification. So does the report of a call that gave up after 55 minutes. A 700-line answer of about 6,300 characters arrived cut after line 443.

The `TeammateIdle` hook publishes every final answer. When no `Agent` call waits for the teammate, the `teammate-report` mod replaces a notification that lacks part of the report with the published report. The same follow-up then arrived whole. A notification that has the whole report passes unchanged.

The replacement is plain text, because the notification cannot carry the report. A rewrite with the full report in the `result` field reached the lead cut at the same place. A rewrite with the report in a second field reached the lead without that field.

## A finished teammate is hidden, not stopped

A stopped teammate loses its context and its cache. `team-panes.sh` moves the pane of a finished teammate to a background tmux window with `break-pane`. On the teammate's next tool call, `join-pane` brings the pane back. The teammates end when the lead exits.

The hook compares the tmux server pid in `$TMUX` with the pid of the running server. Without that check, the exit hook of an old lead closed a new layout that reused the socket after a `kill-server`.

## Dispatch is the default for independent pieces

A first wording left the choice to Claude, and Claude did the work itself in two runs. The rule in `dispatch.md` now makes dispatch the default for two or more independent pieces. Claude dispatched three separate investigations in three of three runs. A single-pass check of three files stayed in the lead in four of four runs.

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
