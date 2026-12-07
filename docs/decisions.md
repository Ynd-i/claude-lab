# Design decisions

Each section gives a decision, the reason for it, and the measurement behind it. The measurements come from Claude Code 2.1.333 and 2.1.334 on a Claude subscription, with Haiku as the model. The cache figures are read from `usage.cache_creation` in the session transcripts.

## Agents run as teammates in separate processes

A subscription caches the prompt of a main conversation for 1 hour. The requests of an ordinary subagent fall outside that bucket and get 5 minutes. In one run, three subagents each wrote 23,000 to 25,000 tokens to the 5-minute cache and none to the 1-hour cache. On the same request, three teammates in tmux panes each wrote 22,000 to 37,000 tokens to the 1-hour cache and none to the 5-minute cache.

The `teammateMode` setting is `tmux`, because an in-process teammate also gets 5 minutes.

The setting `subagentPromptCacheTtl: "1h"` was tried and removed. The setting moves a subagent's cache writes to the 1-hour cache. Claude Code's documentation says that the API bills 1-hour cache writes at a higher rate when you choose the lifetime yourself. A main conversation gets the 1-hour cache by default on a subscription.

## A hook turns every `Agent` call into a teammate

Claude often calls `Agent` without a `name`, and an unnamed call starts an ordinary subagent. `guard-agent.sh` returns `updatedInput` with a name added, so Claude Code starts a teammate. Claude Code makes a repeated name unique.

A teammate cannot start teammates. Before the guard, an `Agent` call from a teammate started a subagent that wrote 21,092 tokens to the 5-minute cache. The guard refuses an `Agent` call from a teammate, and it refuses workflows.

The hook keeps the other fields of the call. A teammate that a Haiku lead started with `model: "sonnet"` ran on Sonnet. A call with `isolation: "worktree"` starts no teammate: Claude Code starts an ordinary subagent, and the `teammates-only` mod refused it. The hook now makes the worktree itself.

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

## A teammate ends when its report arrives

An earlier version kept a finished teammate for follow-up work and hid its pane in a background window. In real use, that failed in two ways:

- Skills are written for subagents, which end when they report. pstack starts a fresh agent for each round, so a kept teammate was not used again. It held a Claude Code process, a tmux window and its worktree until the lead exited. `dispatch.md` told the lead that a skill's rules on stopping win, but an Opus lead that ran pstack left two finished teammates alive for more than 10 minutes.
- Claude Code 2.1.337 keeps a teammate in a pane as a task in the lead, and only an in-process teammate can mark that task idle. The lead's list showed each finished teammate as running, with a timer. The lead's view of the teammate showed the brief and a spinner, with no output.

The `teammate-report` mod now calls `TaskStop` for the teammate after it delivers the report. The call runs on a timer, so the hook does not wait for the pane to close. In a lab session with a Haiku lead, the pane of a teammate closed within 2 seconds of its report. The lead's list showed the teammate as stopped and then removed it. A later `SendMessage` to the teammate failed at once with "no agent named 'firstline' is reachable".

An idle notification does not show that a teammate is done. A teammate that started a background command and ended its turn to wait for it sent an idle notification with the `idleReason` "available", the same as a final report. The first version of the stop ended that teammate after 8 seconds, and its 40-second command ended with it. So the teammate decides: its `Stop` hook keeps an answer only when the hook input lists no `background_tasks` and no `session_crons`, and the mod stops a teammate only when it finds that answer published as a report. In a rerun, the teammate sent its note, stayed alive while the command ran, and closed within 2 seconds of its final report. Esc in a teammate's pane runs no `Stop` hook and sends no notification, so the teammate stays.

The cost is the follow-up to a teammate with a warm cache. A follow-up now starts a new teammate, which builds its context again.

`team-panes.sh` still moves the pane of a finished teammate to a background tmux window with `break-pane`, so a working teammate gets the slot without a wait for the stop.

## Dispatch is the default for independent pieces

A first wording left the choice to Claude, and Claude did the work itself in two runs. The rule in `dispatch.md` now makes dispatch the default for two or more independent pieces. Claude dispatched three separate investigations in three of three runs. A single-pass check of three files stayed in the lead in four of four runs.

An earlier wording capped a dispatch at three teammates. The cap was removed, and the prompt now says that a skill's own rules on agents win over the defaults. A request for a workflow with 10 workers started 10 teammates.

## A teammate's worktree is made by the hook and destroyed with the teammate

Skills give each agent that writes files its own worktree, so that parallel writers do not share a checkout. For a call with `isolation: "worktree"`, `guard-agent.sh` makes a git worktree on a new branch at the lead's commit, drops the field, and tells the teammate in its brief to work only there. Two teammates on Haiku each wrote a file in their own worktree, and the lead's checkout stayed clean.

A worktree is a full checkout, so it is destroyed as early as it is safe. The teammate's `SessionEnd` hook destroys it when the teammate is stopped: after a `TaskStop`, the folder was gone within 6 seconds. The lead's `SessionEnd` hook destroys every worktree that the lead still owns: the folder was gone within 4 seconds of the lead's exit. A lead that ends without its hook leaves worktrees behind, and the next launch in the same repository destroys those. The launcher exports the pid of the lead's process, and a worktree's folder names that pid, so a sweep can tell a lead that is gone.

Destroying does not lose work. Uncommitted changes are first committed on the teammate's branch: a file that a teammate left uncommitted was on its branch after the lead's exit. The branch is deleted only when the lead's checkout already has all its commits.

The isolation is an instruction, not a barrier. A teammate's process still starts in the lead's checkout, because Claude Code gives a teammate no working directory of its own.

## Working teammates have slots beside the lead

Claude Code makes a teammate by splitting a pane of the lead's window. When no pane can be split, the `Agent` call fails with "no space for new pane". In a window of 120 columns and 24 rows, tmux refused 10 of 27 calls, and the lead did not always retry.

The lead's window has slots: as many panes as fit with 3 rows each, the least that tmux can split again, and at most 9. `team-panes.sh` gives each working teammate a slot. With more working teammates than slots, the last slot is an overview that lists the others, and those work in background windows. Before the lead starts a teammate, the hook frees one slot for it. A slot that a finished teammate leaves goes to the oldest working teammate without one.

In a window of 200 columns and 50 rows, 12 of 12 calls in one message started a teammate. Eight teammates had a slot, the overview was the ninth pane, and four teammates worked in background windows.

The hook compares the tmux server pid in `$TMUX` with the pid of the running server. Without that check, the exit hook of an old lead closed a new layout that reused the socket after a `kill-server`.

## Without a terminal, an agent runs as a headless process

The Claude desktop app starts its own `claude` with stream-json input and output, so the launcher never runs there. A session without a terminal has no pane teammates. In Claude Code 2.1.334 the function that picks a teammate's mode returns in-process for every non-interactive session, before it reads `teammateMode`. In a run in the app's mode, a named `Agent` call started an ordinary agent, and the `teammates-only` mod refused it.

The cache split is the same as in the CLI. In one session in the desktop app, the lead wrote 159,198 tokens to the 1-hour cache and none to the 5-minute cache. Its subagent wrote 143,119 tokens to the 5-minute cache and none to the 1-hour cache.

A headless `claude -p` process is a main conversation. In 18 runs, a headless teammate wrote 13,000 to 30,000 tokens to the 1-hour cache and none to the 5-minute cache. The 15 leads of those runs wrote none to the 5-minute cache either. So the `headless-teammates` mod runs each `Agent` call of the main conversation as one such process.

The mod answers the `Agent` call in a `tool.run` hook. Claude Code fires `tool.run` only after the `PreToolUse` hooks and the permission check have allowed the call, so a settings hook that refuses an `Agent` call also stops the teammate. The first version answered in a `tool.call` hook, which runs ahead of them. In a headless run with that version, a global `PreToolUse` hook that refuses Fable agents did not run, and a teammate started on Fable. With the `tool.run` hook, the same run got the hook's refusal, and a call for Haiku still started a teammate. The answer must have a shape of the Agent tool's own result: a plain text answer failed with "does not match its output shape". The mod returns the shape of an agent that was launched in the background, so the call returns at once, as in the CLI. When the process ends, the mod submits the report as a prompt, which starts a new turn in an idle lead. A report of 700 lines and 6,191 characters arrived whole.

The mod owns the whole life of a teammate: its name, its process, and its worktree. An earlier sketch had a bash script start the process. A stop would then need the mod and the script to agree about one teammate.

A headless teammate ends when it reports, as a pane teammate does. The first version kept a finished teammate, and `SendMessage` resumed its session with `claude -p --resume`. That worked: in one run the resumed session kept its id and answered. It was removed for the first reason in "A teammate ends when its report arrives": skills start a fresh agent for each round, and a kept teammate held its worktree until the session ended. The worktree is now destroyed before the report is submitted, so the branch in the report has all the teammate's work. In one run, the lead found no worktree left when it read the report. The call's result says that the agent cannot be continued. A name is given once in a session, because the report of an ended teammate can still be on its way when the next call comes.

A teammate is working from the moment its call is accepted, before its process exists. The calls of one message run together. Before this rule, two worktree calls with the same description took the same name, and the first report was lost.

The process starts in a clean environment, with the lead's `HOME`, `PATH` and a few more variables. Every measurement above comes from that environment, in which the process uses the login of the `claude` CLI. The environment that the desktop app gives the lead was not tried.

A headless session takes its model from `--model`, then from its agent definition, then from `ANTHROPIC_MODEL`, then from the settings. In three runs, `--model sonnet` won over an agent definition with `model: haiku`, and that definition won over `ANTHROPIC_MODEL`. The mod passes the call's model as `--model` and the lead's model as `ANTHROPIC_MODEL`. A teammate then gets the lead's model in the same cases as a subagent. In a run with a lead on Haiku and settings that name Opus, both teammates ran on Haiku.

The teammate's binary is the lead's own, which the mod reads with `ps` from the lead's process id. `CLAUDE_CODE_EXECPATH` was not set in the session. The lead's permission mode comes from the engine's `mode` state at each start. With a lead in the accept-edits mode, the teammate's transcript had the same mode.

`TaskStop` ends the process. In one run, the teammate's process was gone within 2 seconds of the `TaskStop` call, 88 seconds before its own command would have ended. The end of the session does the same for a teammate that still works.

The mod loads through `CLAUDE_CODE_PLUGIN_DIRS`, which the desktop app's environment editor can set. The mod acts only in a session that is not interactive, so it has no effect in an interactive CLI session. The dispatch rules join the system prompt as a section of their own, because the app cannot pass `--append-system-prompt`.

A command that the lead runs in its shell inherits `CLAUDE_CODE_PLUGIN_DIRS`. A `claude -p` run started there would load the mod, start teammates, and end before any report. So the lead sets `CLAUDE_LAB_LEAD` to its own process id, and the mod stays out of a session that finds another lead's id there. A teammate starts with the same variable.

An independent review of the first version found these gaps, and each has a test now:

- The engine drops a prompt while a Stop stands, and the call still resolves. A report that finished then was lost. The mod keeps a dropped report and adds it to the next prompt that enters. A slash command does not take it, because the model may never read that prompt. The end of the conversation discards it.
- A stop destroyed the worktree while the process could still write to it. The stop now waits until the process is gone. When the worktree cannot be destroyed, the stop still succeeds and says where the worktree stays.
- With agent teams on in the user's settings, a named `Agent` call in a teammate starts an in-process teammate, which the `teammates-only` mod lets through. A teammate therefore starts without the `Agent` tool.
- An `Agent` call that asks for a fork was started as a teammate with an empty conversation. It is refused, as a command's fork is.
- A session that ended while a worktree was made left a process and a worktree that nobody would stop.
- The worktree script ran under the 30-second default of a mod's command. It now gets 10 minutes, the longest that the engine allows.

A later review found one more gap, and it has a test too. A call that the person interrupted while its worktree was made still started a teammate. The engine goes on without a hook whose call was interrupted, but the hook runs on, and the lead never got the teammate's name. So the lead could not stop the teammate or expect its report. In the test, the teammate ran to its end, and its report arrived as a new turn. Once the worktree exists, the mod now checks whether the call was interrupted. If it was, the mod starts no process and destroys the worktree.

## A message reaches a working headless teammate through its stdin

The first version refused a `SendMessage` to a working headless teammate. The lead could only stop the teammate and start a new one, and the teammate's context was lost.

A headless session reads messages from its stdin while a turn runs. These runs used `--input-format stream-json` on Claude Code 2.1.334. In 3 of 3 runs, a message that was written during a 12-second Bash call entered the conversation 0.01 seconds after that call's result, and the teammate acted on it at its next step. In 2 of 2 runs, a message that was written while the teammate only wrote text waited for the end of the turn and then started a second turn. A message interrupts nothing.

The mod cannot write to a process that it has started. `$.process.spawn` writes its input once and closes it. `$.process.open` keeps the input open, and it worked on 2.1.337, but the 2.1.334 that the desktop app bundles answered "$.process.open is not a function". So the teammate's stdin is a file, the inbox. `team-feed.sh` pipes `tail -f` of the inbox into the process, and the mod appends one line to the inbox for each message. In a probe on 2.1.334, a line reached the child 0.01 seconds after the write. The script names `tail` and `pkill` by their full paths. With a bare `tail`, a shim on the `PATH` ran in its place, `pkill -x tail` missed it, and the shell did not end after the child ended.

With its stdin open, the process stays after its turn: in one run it was idle for 25 seconds. So the mod decides when a teammate has reported, and ends the process then. With `--replay-user-messages`, the process prints a line at the moment a message enters the conversation, one for each of the 10 messages in 5 runs. A teammate has reported when a turn has ended and every line that was written to its inbox has entered. The mod counts a message before it writes the line. Otherwise a result that arrives during the write is taken for the report, and the lead is told that a lost message was sent.

The report holds the result of every turn. In the 2 runs where the message waited, the second result answered only the message.

The mod answers `SendMessage` in a `tool.run` hook, as it answers `Agent`. The answer has the shape of the tool's own result, `{ success, message }`, which was read from a real call on 2.1.334.

Three runs in the app's mode on 2.1.334, with a Haiku lead, checked the whole path:

- The lead sent a message 1.8 seconds after it started a teammate, which was in a 15-second `sleep`. The teammate ran the command from the message before its next step, and the report listed that command's output first. A message after the report got the engine's own answer, "No agent named 'slow-steps' is reachable".
- The lead sent a message while a teammate wrote an essay. The report of 2,192 characters held the essay and then the answer to the message.
- `TaskStop` on a working teammate left no process and no inbox.

In a fourth run, the person asked the lead to pass a fact on to the teammate and named no tool. The lead addressed the teammate by the description of its call, `slow steps`, and the engine answered that nobody has that name. So the mod reads a name that it does not know the way it makes a name from a description, for `SendMessage` and for `TaskStop`. In the next run, the same message reached `slow-steps`, and the report listed the command's output.

After each run, no inbox and no `tail` process was left. The transcript of each of the 3 teammates that the mod ended after a report was complete: it had the usage of the last answer, which the usage report reads.

An independent check of the change found one loss against the first version. A lead that is killed outright cannot end its teammates. The first version's teammate ended after its turn. With its stdin open, the teammate finished its turn and then stayed: its process, the `tail` and the inbox were still there 2.5 minutes later. So `team-feed.sh` watches the lead's process and ends the `tail` once the lead is gone. The teammate then reads the end of its input and ends by itself. In one run with a lead that was killed with `SIGKILL`, the `tail` was gone 2 seconds later. The teammate's process, the script and the inbox were gone when the teammate's turn had ended, about 95 seconds after its start.

One case was not measured: a hook in the teammate's session that drops a message. The mod would wait for a line that never enters, and the lead would have to stop the teammate.

## A headless teammate is a background task of the lead

The first versions started a teammate's process with `$.process.spawn`. Claude Code kept no task for that process. The desktop app lists a session's background tasks, and the list had no teammate in it. The process printed JSON to the mod alone, so nobody could watch a teammate work. In one run in the app's mode, the lead's output had no task event from a teammate's start to its report. Every measurement in this section comes from Claude Code 2.1.337 with a Haiku lead. Two runs were repeated with the 2.1.335 that the desktop app bundles: a teammate reported, and a teammate in a worktree was stopped as the app stops it. With the 2.1.334 that it bundled before, a teammate reported too.

A mod cannot make a task of its own, but it can start a background command. From a `tool.run` hook, `$.tool.call` of `Bash` with `run_in_background` answered at once with a task id and the path of the task's output file. The host got a `task_started` event and a `background_tasks_changed` event for a task of the type `local_bash`, under the call's description. The mod therefore starts each teammate's process as such a command, with the description `teammate <name>`.

The command is `team-headless.sh run <folder>`, and nothing else. Settings hooks read a Bash command, and a guard that cannot parse a long command line refuses it. So the teammate's own command and its environment are in a file in the folder, with a NUL after each argument. An argument with a line break stays one argument, which keeps a line break in a call's `model` from adding a flag.

The task's output is for a person. The process prints one JSON line for each event, and the script prints one line for each step: what the teammate says, each tool call, the first 200 characters of each tool result, each message that enters, and the end of each turn. The script keeps the JSON lines in the folder's `stream` file. The mod follows that file with `tail -f`, for the two facts that it needs: a message has entered, and a turn has ended. The rule for a report is unchanged.

The mod ends a teammate with `TaskStop` on its task. Claude Code then sends SIGTERM to every process under the task. In one run, a teammate's `claude`, the `tail` of its inbox and a `python3` that it had started were all gone after a stop. `TaskStop` returns before they are gone: in one run, the command still ran when the call had returned. So the script writes a last line to the stream once no process of its command is left, and the mod waits for that line before it destroys the worktree. The script starts the command in a process group of its own, because a process whose parent has ended is no longer under the script, and the group still reaches it.

The app's stop button stops the task the same way, and the mod gets no event for it. The runs sent the app's own request, `stop_task`, to the lead. The last line of the stream says that the task was stopped, and the mod then removes the folder and the worktree. In one run, a file that the teammate had not committed was on its branch after the stop. The mod tells the lead nothing, because Claude Code does: its notice, "was stopped by the user or by the app connected to this session", starts no turn and reaches the lead with its next one. The first version also sent the lead a failure, and the lead then took a turn only to read the output of a teammate that the person had just stopped.

A stop that the mod asks for sends the lead no such notice: none came in 4 runs. A task whose process ends by itself makes Claude Code send the lead a notification, in 5 of 5 runs. The mod tells the lead of that failure itself, so it drops the notification. The host then gets the warning "Prompt dropped by a hook" with the mod's reason.

A teammate that has reported therefore ends as a stopped task. The host gets the status `stopped` for it, and its output ends with `[killed]`. Ending the process with the exit code 0 would give the status `completed`, and also a notification for every teammate, which the mod would drop with one warning each.

The `Agent` call now answers when the task has started, and the answer has the path of the task's output. Claude Code's text for that answer leaves the path out, so the mod attaches one line with it. In one run, the lead named the file in its reply.

Runs in the app's mode checked the whole path:

- A teammate counted the lines of a file. The host got the task `teammate count-lines`, the task's output showed the brief, the `wc` call, its result and the answer, and the report arrived as a new turn.
- Two teammates of one message each got a task and a report.
- A message that the lead sent while a teammate ran a 20-second command entered when the command had ended, and the task's output showed it.
- `TaskStop` with the teammate's name answered "Stopped teammate", and nothing more reached the lead.
- A teammate in a worktree committed a file. The report named the branch, and the worktree was gone after the run.
- A teammate whose process was ended from outside was reported as failed with `exit 143` and the path of its output.
- A teammate that worked for 153 seconds reported. A background command has no time limit, unlike a Bash call in the foreground, which ends after 2 minutes by default.

After the runs, no folder and no process of a teammate was left, except where the test itself had ended `team-feed.sh` from outside: its `tail` then stayed.

An independent review found these gaps, and each has a test now:

- A script that ended before its command started wrote no last line. That happens without `jq`, or when the teammate's folder is gone. The mod dropped Claude Code's notification and waited for the line forever, so the lead heard nothing. The script now writes the last line at every end from its first step on. A notification for a teammate that still waits for the line now ends the wait, and the teammate is reported as failed.
- The last line came while a process of the command could still write. The script first waited up to 4 seconds for the process group to end. In the next run, a stop from the app left the worktree: Claude Code kills a stopped task outright about 1.4 seconds after the signal, and the script was killed while it waited. The script now gives the group 0.6 seconds and then kills it. In 2 runs, a teammate that was stopped during a 100-second command left no process, and a file that it had not committed was on its branch.
- The folders were in `/tmp`, where another user of the machine could make the parent folder first and put a command of their own in a teammate's folder. They are now in the user's own temporary folder where there is one, and `prepare` refuses a parent folder that it does not own.
- The sweep of old folders removed the folder of a teammate that had worked for two days. It now leaves a folder whose command still runs.
- A signal from another source than a stop made the mod say nothing, while it still dropped Claude Code's notification. The mod now lets that notification pass for a task that it says nothing about.
- A teammate started inside the Bash sandbox of a lead that has one, where a process that the mod starts itself does not. The call now asks for no sandbox. In one run with a lead whose sandbox was on, a teammate reported.

Two findings stay open. A `TaskStop` that another hook refuses leaves the process running, and the mod still removes the worktree after 5 seconds. A stop that arrives while a teammate starts makes its `Agent` call answer 5 seconds late.

Two other designs were tried or weighed:

- The notification could carry the report. In one run, a hook replaced the notification's text, and the lead read the new text. But a teammate's process never ends by itself after a report, because its stdin stays open for messages. The mod has to stop it, and a stopped task sends no notification.
- A second task could only show the output, beside a process that the mod starts as before. The stop button would then stop the viewer and leave the teammate running.

## The lead is told when a teammate waits for approval

When a teammate's call needs the person's approval, Claude Code draws the dialog in the lead's pane and tells the lead's model nothing. The `teammate-ask` mod tells it which teammate waits, for which call, and why. The lead cannot answer: Claude Code keeps that answer for the person. So the message tells the lead to say so to the user in one line, and to stop the teammate with `TaskStop` when the call should not run.

The request that led to it was a teammate whose Bash call Claude Code could not parse. Claude Code marks that check as one that no classifier may approve, and its denial text says a deleting command "needs the user". The lead did not know the teammate waited. That check rarely blocks such a script, so no rule against heredoc scripts went into the brief.

What a throwaway prototype measured, on Claude Code 2.1.337 with a Haiku lead, in the default permission mode, with a teammate that ran `echo hi )`:

- A pane teammate loads the lead's `--plugin-dir` mods, so one mod runs in the lead and in each teammate.
- In the teammate, `tool.check` resolves with `ask` before the request is forwarded to the lead. The lead's notification came 40 ms, 143 ms and 297 ms later in three runs. A note that the hook writes and awaits before it returns the verdict is on disk when the lead looks.
- In the lead, `classic.Notification` fires with the type `worker_permission_prompt` and the message `asker needs permission for Bash`. It names the teammate and the tool, and has no command.
- `classic.PermissionRequest` fired in neither process. The lead's `session.receive` did not see the request, and the team's inbox file stayed empty. So the call's details come from the teammate.
- The teammate's own address is only in its process arguments, as `--agent-id asker@session-164f6d67`. The session's `agentType` was `general-purpose`. The mod reads the arguments with `ps`, from the process id in the hook's environment.
- `$.prompt.submit` inside the `classic.Notification` hook is refused, because it would wait on the turn that the hook may hold. From `$.clock.after(0, ...)` it works. With `wait: false`, the lead took a turn 2 seconds later while the dialog was still open.

The teammate writes the call to `<name>@<team>.ask` in the folder that holds the `.report` files, and the lead reads it when the notification arrives. The mod never changes a verdict, and a failed write does not fail the check. The note stays after it is read. It holds only the latest call, so two calls of one teammate that ask at once both show the later one. `team-report.sh` deletes files with `find -mtime +1`, which matches a file that is at least two days old.

A real session then showed a second place for the dialog. What it measured, on Claude Code 2.1.337 with a Haiku lead, in the mode that skips permission prompts, with a teammate whose call Claude Code's person-only safety check caught ("Claude Code can't be sure it read this command the way the shell will, so it can't rule out a dangerous removal"):

- The dialog opened in the teammate's own pane, not the lead's. The lead's process got no notification, so the first build told the lead nothing.
- The dialog says "Claude Code will automatically block this request in 1:53, to avoid holding up an unattended session", seven seconds in. So the window is 2 minutes. After the block, the teammate reported the call as blocked, 2 minutes 15 seconds after it started.
- In the teammate, `tool.check` resolved `ask` with the check's reason. `classic.PermissionRequest` fired 25 ms later, with `tool_name`, `tool_input` and `permission_mode: "bypassPermissions"`, and its `next(e)` resolved `{}`. `classic.Notification` of type `permission_prompt` ("Claude needs your permission") fired 6 seconds later.
- From a `$.clock.after(0, ...)` timer in the teammate, `$.session.send({ to: 'team-lead', text })` resolved `{ isDelivered: true }`. The lead's `session.receive` saw it 0.85 s later, with the origin `{ kind: 'peer', plugin, teammate: 'asker' }`, and the lead took a turn on it while the dialog was still open.
- In the default permission mode, where the dialog goes to the lead, `classic.PermissionRequest` fired in neither process within 76 seconds. So the two places do not overlap: a `classic.PermissionRequest` in a teammate means that the dialog is in that teammate's pane.
- A `$.tool.check` query in the mode that skips permission prompts gave `ask` with that reason for the blocked command, and for a harmless Python heredoc that holds a JavaScript template literal and is followed by a `grep` line. It gave `allow` for `echo hi )`. In the default mode, `echo hi )` asks with the reason "Parse error".

No single event covers both places. The notification of the lead's pane never fires for a dialog in the teammate's pane, and `classic.PermissionRequest` never fires for a dialog in the lead's pane. So the mod has two paths. The teammate's `classic.PermissionRequest` hook sends the message to `team-lead` itself, with the reason from the latest `tool.check` when it is the same call. The hook passes the request on and never decides it. One function builds both messages, and only the place of the dialog differs.

With the mod, both places were run again. In the mode that skips permission prompts, the message reached the lead while the teammate's dialog still showed 1:47. The lead told the user and left the teammate alone. Claude Code blocked the call after 2 minutes, the teammate reported the block, and its pane closed. In the default mode, the lead got one message for the dialog in its own pane.

Later runs showed that the place of the dialog follows the permission mode and not the kind of check. The same person-only command, the harmless heredoc, opened its dialog in the lead's pane in the default mode and in the accept-edits mode, with one message to the lead each time and no timed block. In the mode that skips permission prompts it opened in the teammate's own pane. Auto mode was not measured. In one run on Haiku the lead could not start a teammate there, because the classifier gave no verdict for an `Agent` call whose input a hook had changed.

Two independent reviews then found gaps, and each has a test or a check now. The mod's tests faked the shell commands, so a writer and a reader that disagreed still passed. The shell work is now `team-ask.sh`, and `tests/team-ask.test.sh` runs it for real, with quotes, backticks, `$(id)`, a backslash and a newline in the note. The lead's path treats a note of another tool than the notification's as no note. The teammate's path sends only when no other hook answered the request. The call is fenced in the notice, with a fence longer than any run of backticks in it, and the notice says that the fenced text is data.

## A guard blocks `tmux kill-*` on the layout's own server

A teammate ran a bare `tmux kill-server` during a test and closed the whole layout. `guard-tmux.sh` blocks a `tmux kill-*` command that has no `-L` or `-S`.

## The layout ends with its last terminal

Closing the terminal tab used to leave the tmux server running, with the lead and its teammates inside it. Several layouts then ran with no tab to read them from.

`layout.tmux.conf` sets a hook on `client-attached` that turns on `destroy-unattached`. The launcher creates the session before any client attaches, and tmux destroys a session with that option and no client at once, so the option cannot be set at creation. The first client sets it. The session then ends with its last client, and the server ends with its last session.

Three variants passed the same four checks on tmux 3.6a: the session lives before any client, closing one of two clients keeps it, closing the last one ends the server, and a client on a terminal that is hung up ends the server. The variants were the hook on attach, a `client-detached` hook that runs `kill-server` when no client is left, and `destroy-unattached` set in the launcher's attach command. The hook on attach won because it lives in the file that the test loads, so the test checks the real setting.

In a real layout, when tmux hangs up the lead, its `SessionEnd` hooks still run and the usage record is saved.

## Each launch has its own tmux server

Every `claude-lab ui` used the server `claude-lab` and the session `claude-lab`. A second launch found that session and attached to it, so two tabs showed the same lead instead of two layouts.

The launcher now names the server `claude-lab-<pid>`, after its own pid, which becomes the attached client. The layout's options are global to its server: `@lab_lead`, the tab title and the `client-attached` hook. One server per layout keeps them apart with no change to the hooks, which reach their own server through `$TMUX`. Several sessions in one server would need those options per session instead.

In a check with two launches, each got its own server and its own lead. Closing one tab ended that server and left the other lead running. `CLAUDE_LAB_TMUX` still names the server when it is set.

## The terminal tab shows the lead's state and a dot per teammate

Several layouts run side by side, and the person reads them from the terminal's tab list. The tab used to show the title of the focused pane, so it changed to a teammate's name when a teammate pane had focus, and it said nothing about who was working.

The tab now reads `✳ fix-login` when the lead waits for the person, and `● fix-login ●●○` when the lead works and three teammates exist. The name is always the lead's. A dot is `●` for a working teammate and `○` for a finished one. The lead and the overview pane get no dot.

Claude Code 2.1.337 sets the pane title to `✳ Claude Code` at start and to `✳ <session name>` about 1 second after the first prompt. The `✳` did not change during a 30 second turn, so it carries no state. The format removes a leading `✳ ` and puts the lab's own mark in front.

The state has one owner, the pane option `@lab_idle`, which already meant that a session finished its turn. `layout.tmux.conf` sets it when it loads, because the only pane at that time is the lead. The lead's `Stop` sets it, and the lead's `UserPromptSubmit` and `PreToolUse` clear it. A `TeammateIdle` event never changes the lead's mark. The title is a tmux format that loops over the panes of the session, so no second copy of the state exists and nothing can drift from it. tmux recomputed the title within 2 seconds of a pane option change, with no `refresh-client`.

`Stop` does not run on an interrupt, so the lead keeps `●` after an Esc until the next turn ends.

## The layout uses fullscreen rendering

The classic renderer prints its header again on each terminal resize, and tmux keeps every copy in the scrollback. `claude-lab ui` sets `CLAUDE_CODE_NO_FLICKER=1`. With that variable set, the scrollback stayed at 0 lines across four resizes.

## Agent view is off in lab sessions

With agent view on, the left arrow on an empty prompt moves the session to Claude Code's background service. A session there no longer runs in its tmux pane, so the pane hooks stop applying to it. The launcher sets `disableAgentView`.

## The command is `/run-block`, not `/run`

Claude Code ships a command named `run`. `claude plugin validate` refuses a mod that registers that name.

## The usage report reads the transcripts

Claude Code writes the usage of each request to the session's transcript, with the cache writes split into the 5-minute and the 1-hour cache. `usage.sh` adds those figures for the lead, for each teammate, and for each side agent in a session's `subagents` folder. A teammate's transcript names its team, and the team is named after the first 8 characters of the lead's session id. The transcript of a headless teammate names no team: "A note links a headless teammate to its lead" gives the link for one.

The usage of a request is on every row of its message. One lead had 37 such rows for 14 requests, so the report counts each message once.

A request that comes more than 5 minutes after the agent's last one shows whether the cache lasted. The report calls it cold when it wrote more to the cache than it read.

The subscription's meter is not in a transcript. The status line receives it, so `statusline.sh` notes each new value with its time, and the report shows the first and the last.

## A lab session leaves a usage record

The report alone could not answer "does the lab suit this work?" in a later session. It was computed on request, the meter figures left `/tmp` after a day, and its output had no request times. So the lead's `SessionEnd` hook saves a record, and `claude-lab usage --save` writes the same file at any time.

The record is one Markdown file, written for a reader with no other context. It explains its terms, then gives the report, every request, the meter at each change, and the refused calls. The requests matter most: the gap before each request shows how long an agent waited, which is the case the 1-hour cache exists for.

The estimate against a 5-minute cache counts the requests that came back after 5 to 60 idle minutes and still read the cache. With a 5-minute cache those tokens would be written again at 1.25 units and not read at 0.1. Against that, each 1-hour write costs 2 units and not 1.25. A session of short tasks has a negative net: one test with 14 teammates and no long wait paid 268k units more. A real task with long script runs is what the record is meant to measure.

The record leaves out prompt text and reply text, so a file can be shared without the work it describes. The hook saves the record 3 seconds after the lead ends, when the teammates have stopped. Saving twice replaces the file.

## A note links a headless teammate to its lead

The transcript of a headless teammate names no team and no lead. Its process is a main conversation of its own, and Claude Code files the transcript under the folder that the process ran in. A teammate with a worktree therefore has its transcript in another project folder than the lead. Before this link, the report of a lead that had run two headless teammates said "the lead, 0 teammates".

The mod chooses the session id of each teammate and starts the process with `--session-id`. In one run, a process that was started with that flag wrote its transcript under the id, and its JSON result named the same id. Before the process starts, the mod gives `usage.sh --teammate` the lead's session id, the teammate's session id, and the teammate's name. `usage.sh` writes one note per teammate, `/tmp/claude-lab-<uid>/<lead session id>/<teammate session id>.headless`, with the name in it. For the report, `usage.sh` reads the notes of the lead and looks for each transcript by its session id in every project folder.

The JSON that a process prints when it ends also has the session id, and the mod could read the id there without a flag. That was not done, because a teammate that is stopped prints nothing. Its requests would be missing from the report, and `--watch` would not show a teammate that still works.

`usage.sh` writes the note and reads it, so the place and the form of the note are in one file. The mod knows only the command. Each teammate has a note of its own, because the calls of one message start together and would otherwise write one file at the same time.

The report groups requests by the agent's name. A lead that is resumed runs in a new process, and that process can give a name again. The report therefore numbers a name that occurs again, as in `count-lines.2`. The mod's own names hold no dot.

A note is in `/tmp` with the lab's other notes, and it lasts about as long: a lab session in the CLI deletes every note that is older than a day when it starts a teammate. The saved record is what lasts, so a session in the desktop app saves one too. The launcher's `SessionEnd` hook is not loaded there, because the app does not run the launcher. The mod runs the same command, `usage.sh --hook`, in its `session.end` hook, with the transcript of the conversation that ends. A place that lasts, such as the folder of the records, was not chosen for the note, because it needs a rule for when a note is deleted.

These measurements come from Claude Code 2.1.337. In one run in the app's mode with a Haiku lead, the report listed both teammates, and one of them had worked in a worktree. The two teammates wrote 21,969 and 22,485 tokens to the 1-hour cache and none to the 5-minute cache. That lead still ran 20 seconds after its input closed, so it was ended with SIGTERM. Its `session.end` hook ran, and the record was saved 3 seconds after the lead's exit, with the requests of both teammates.

## Token cost of a teammate

For the same audit task, a subagent cost 72,553 weighted units and a teammate cost 80,866. One unit is the price of one uncached input token. The weights were 2 for a 1-hour cache write, 1.25 for a 5-minute cache write, 0.1 for a cache read, and 5 for output.
