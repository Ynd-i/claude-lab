# claude-lab

An experimental launcher for the Claude Code CLI. It starts `claude` with extra settings, hooks, and mods for that one session. Your normal `claude` command and your `~/.claude` folder stay unchanged.

This project is unofficial and is not affiliated with Anthropic. It is a beta. It depends on two experimental Claude Code features, agent teams and mods. It was tested on Claude Code 2.1.334 on macOS with a Claude subscription.

## What a lab session changes

- **Every agent is a teammate.** On a Claude subscription, an ordinary subagent keeps its prompt cache for 5 minutes. A main conversation keeps its prompt cache for 1 hour. In a lab session, each `Agent` call starts a teammate. A teammate is a separate Claude Code process, so it counts as a main conversation. A mod refuses every other agent, such as a workflow's agents or a `/fork`.
- **A teammate's report arrives whole.** An `Agent` call returns at once, as in plain Claude Code, and the report arrives later as a message. Claude Code cuts that message at 4,000 characters. A lab session delivers the full report.
- **A teammate ends when it reports.** The lab stops a teammate as soon as its report reaches the lead, as a subagent ends when it returns. For more work, Claude starts a new teammate. A teammate that waits for a background command or a scheduled wakeup stays, and so does one that you interrupt in its pane.
- **Teammates work in tmux panes.** `claude-lab ui` opens a tmux layout with the lead session on the left. The number of teammates has no cap. The lead's window has up to 9 slots for working teammates, and fewer when it is short. With more working teammates than slots, the last slot lists the others, which work in background windows.
- **A teammate can work in its own git worktree.** An `Agent` call with `isolation: "worktree"` gets a worktree on its own branch. The worktree is destroyed when the teammate ends or the lead exits. Work that the teammate left uncommitted is first committed on its branch.
- **Claude splits work by default.** An addition to the system prompt tells Claude to give each independent piece of a request to its own teammate. A skill's own rules on agents win over that default.
- **The lead learns when a teammate waits for approval.** When a teammate's call needs your approval, Claude Code shows the dialog in the lead's pane or in the teammate's own pane, and tells the lead's model nothing. In a lab session, the lead gets a message with the teammate's name, the call, and the reason, and the message says which pane holds the dialog. The lead tells you in one line, and stops the teammate if the call should not run. Only you can answer the dialog.
- **`/run-block` runs a suggested command.** The command lists the shell code blocks of the latest reply in a pane. You pick a block with a number key and confirm before the block runs.
- **The status line gets a second row.** The row shows the session name, the cache lifetime, the pull request state, and the weekly usage.

## Requirements

- Claude Code 2.1.334 or later
- A Claude subscription
- tmux 3.1 or later, jq, and bash
- git 2.31 or later, for teammates in worktrees
- macOS. Linux is untested.

## Install

Clone the repository. Then run the launcher by its path, or link the launcher into a folder on your `PATH`.

```bash
git clone https://github.com/Ynd-i/claude-lab.git
ln -s "$PWD/claude-lab/bin/claude-lab" ~/.local/bin/claude-lab
```

## Use

Start the tmux layout:

```bash
claude-lab ui
```

Each `claude-lab ui` starts its own layout on its own tmux server, named `claude-lab-<pid>`. Run it in several terminal tabs to work on several sessions side by side.

The terminal tab shows the lead's state, the lead's name, and one dot for each teammate, as in `● fix-login ●●○`. The mark is `✳` while the lead waits for you and `●` while it works. The name is the one Claude Code gives the session, and it stays the lead's when a teammate pane has focus. Until the session has a name, the tab reads `claude-lab: <folder>`. A dot is `●` for a teammate that works and `○` for one that finished and waits to be stopped. With no teammates the tab has no dots.

To look at a teammate in a background window, press your tmux prefix and then the number of its window. To close the layout, run `/exit` in the lead session and confirm. Closing the terminal tab, or detaching the last client, also ends the layout: tmux ends its server, and the lead and its teammates end with it.

Start one lab session without the layout:

```bash
claude-lab
```

The launcher passes any other arguments to `claude`. Outside tmux, Claude Code opens the teammates in a separate tmux session named `claude-swarm`. Only `claude-lab ui` gives teammates slots beside the lead.

## Use in the Claude desktop app

The desktop app starts Claude Code without a terminal, so the launcher and the tmux layout do not apply there. A mod gives a session in the app the same cache behaviour. Each `Agent` call starts a headless teammate: a separate `claude -p` process, which counts as a main conversation and keeps its prompt cache for 1 hour.

1. Print the line for the app:

   ```bash
   claude-lab desktop
   ```

2. In the desktop app, edit the environment of your local sessions, or make a new one. Add the printed line under **Environment variables**.
3. Start a new session in that environment.

In such a session:

- **An `Agent` call returns at once.** The call's result gives the teammate's name, which is made from the call's description. The report arrives later as a new turn, whole. A report that arrives while you have stopped the lead comes with your next prompt that is not a slash command.
- **You can watch a teammate work.** A teammate is a background task of the session, named `teammate <name>`, so the app lists it with the session's background tasks. The task's output has one line for each step: what the teammate says, each tool call, and the start of each tool result. Claude can read the same output to check on a teammate.
- **A teammate ends when it reports.** As in the CLI, Claude starts a new teammate for more work. `TaskStop` with its name stops a teammate before it reports. So does the stop button of its task in the app. Claude Code then tells Claude at its next turn that the task was stopped.
- **A message reaches a working teammate.** `SendMessage` with its name corrects a teammate or gives it a new fact. The teammate reads the message after the tool call that it is running, or after its turn when it is only writing. After the report, a message no longer reaches it.
- **A teammate runs like a subagent would.** It uses the call's model, or else the model of its agent definition, or else the lead's model. It starts with the lead's permission mode.
- **A teammate can work in its own git worktree.** With `isolation: "worktree"`, the teammate's process starts in the worktree. The worktree is destroyed when the teammate ends, before its report arrives, so the branch that the report names has all its work.
- **No other agent starts.** A workflow, a fork, and an `Agent` call from inside an agent are refused, as in the CLI. A teammate has no `Agent` tool.

A headless teammate uses the login of the `claude` CLI on your machine, so log in there first. The tmux layout, the status line, and `/run-block` are for the CLI only. `claude-lab usage` reports a session of the app when you name the session: see the next section.

## See what a session costs

```bash
claude-lab usage
```

The command reports the newest lab session of the current folder. It prints one row for the lead, one for each teammate, and one for each side agent that Claude Code started inside one of them. Each row gives the requests, the tokens by kind, and a weighted total. The lines below the table name every 5-minute cache write and every agent that came back to an expired cache. The last line shows how far the subscription's 5-hour and 7-day meters moved.

`claude-lab usage --watch` prints the report again every 5 seconds while a session runs. `claude-lab usage <session id>` reports another session.

A session in the desktop app has no status line, so the command cannot find the session by itself, and the report has no meter line. Change to the folder that the session runs in, and run `claude-lab usage <session id>`. The report has one row for each headless teammate, under the name that its `Agent` call returned. A teammate that worked in a worktree has a row too.

### Keep a record for later

When a lab session ends, the launcher saves a record of it in `~/.local/share/claude-lab/usage/`. In the desktop app, the `headless-teammates` mod saves the record. The file name has the start time, the project folder and the session id, such as `20261203-1211-my-app-e1593dfc.md`. `claude-lab usage --save` writes the record of a session that still runs and prints its path.

A record stands on its own. You can give the file to an agent that knows nothing about claude-lab and ask whether the lab suits your work. It contains:

- an explanation of every column and of what the lab is for;
- the report above, with an estimate of what the 1-hour cache saved or cost against a 5-minute cache;
- every request with its time, its tokens, and the seconds since the same agent's request before it;
- the subscription's meter at each change; and
- the teammate starts that failed and the calls that the lab refused.

A record has figures, agent names and the project folder's path. It has no prompt text and no reply text. The newest 200 records are kept. Set `CLAUDE_LAB_RECORDS` to save them in another folder.

## How it works

`bin/claude-lab` builds a settings object and passes it to `claude` with `--settings`. The launcher also passes four `--plugin-dir` folders and `--append-system-prompt`. The launcher writes nothing to `~/.claude`.

| File | What it does |
| --- | --- |
| `bin/claude-lab` | Starts `claude` with the lab settings. With `ui`, it first creates the tmux layout. With `desktop`, it prints the line for the desktop app. |
| `layout.tmux.conf` | Every option of the layout's tmux server. The launcher loads it into the new session. |
| `dispatch.md` | The system prompt addition. It tells Claude when and how to dispatch teammates. |
| `dispatch-headless.md` | The same rules for a session without panes. |
| `guard-agent.sh` | A `PreToolUse` hook. It gives an unnamed `Agent` call a name, so the call starts a teammate. It makes the worktree for a call that asks for one. It refuses an `Agent` call from a teammate, and it refuses workflows. |
| `team-report.sh` | Hooks that keep each teammate's final answer for the `teammate-report` mod. |
| `team-ask.sh` | Keeps the call that a teammate waits on, and prints it for the lead, for the `teammate-ask` mod. |
| `mods/teammates-only` | A mod. It refuses every agent that is not a teammate, in the lead and in each teammate. |
| `mods/teammate-report` | A mod. It replaces an idle notification that cut a teammate's report with the full report, and then stops the teammate. |
| `mods/teammate-ask` | A mod. When the dialog is in the lead's pane, the teammate keeps the call and the lead turns the notification that the teammate waits into a message. When the dialog is in the teammate's pane, the teammate sends the message to the lead itself. The message names the teammate, the call, and the reason. |
| `team-panes.sh` | Hooks that give each working teammate a slot beside the lead, hide a finished teammate's pane, and close the layout when the lead exits. |
| `team-overview.sh` | The pane in the last slot when more teammates work than the window has slots. It lists the teammates without a pane. |
| `team-worktree.sh` | Makes a teammate's worktree. As a `SessionEnd` hook, it destroys the worktree of a teammate that ends and every worktree of a lead that ends. |
| `team-feed.sh` | Gives a headless teammate its stdin: a file that the `headless-teammates` mod appends each message to. It ends the teammate's input when the lead is gone. |
| `team-headless.sh` | Runs a headless teammate as a background command of the lead, so that Claude Code keeps it as a background task. It prints one line for each step of the teammate, and it keeps every line that the teammate's process prints in a file that the `headless-teammates` mod follows. |
| `guard-tmux.sh` | A `PreToolUse` hook. It blocks a `tmux kill-*` command that has no `-L` or `-S`, because that command would close the layout. |
| `statusline.sh` | Prints your own status line and then the lab row. It also notes the subscription's meter for `usage.sh`. |
| `usage.sh` | The `claude-lab usage` report and the saved record. It reads the transcripts of the lead and its teammates. It keeps a note of each headless teammate, because the transcript of one does not name its lead. |
| `mods/run-block` | The `/run-block` command and its pane. |
| `mods/headless-teammates` | A mod for a session without a terminal, such as one in the desktop app. It runs each `Agent` call as a headless `claude` process in a background task of the lead, carries a `SendMessage` to a working teammate, delivers the report as a new turn, and adds `dispatch-headless.md` to the system prompt. It tells `usage.sh` the session id of each teammate, and it saves the usage record when the session ends. In a session with a terminal it does nothing. |

[Design decisions](docs/decisions.md) gives the reason for each part and the measurement behind it.

## Check the mods and the hooks

```bash
claude plugin validate mods/run-block
claude plugin test mods/run-block
claude plugin validate mods/teammate-report
claude plugin test mods/teammate-report
claude plugin validate mods/teammate-ask
claude plugin test mods/teammate-ask
claude plugin validate mods/teammates-only
claude plugin test mods/teammates-only
claude plugin validate mods/headless-teammates
claude plugin test mods/headless-teammates
bash tests/team-report.test.sh
bash tests/team-ask.test.sh
bash tests/team-panes.test.sh
bash tests/team-worktree.test.sh
bash tests/team-feed.test.sh
bash tests/team-headless.test.sh
bash tests/usage.test.sh
```

## Limits

- The hooks depend on details that Claude Code does not document as stable. Two examples are the `agent_type` field in a teammate's hook input and the text of an idle notification. A Claude Code update can break the hooks.
- The lead cannot approve a teammate's call, because Claude Code keeps that answer for the person. The lead only learns that the call waits, whether the dialog is in its own pane or in the teammate's.
- The message about a waiting call depends on two things that Claude Code does not document: the text of the `worker_permission_prompt` notification, for a dialog in the lead's pane, and the `PermissionRequest` event that a teammate gets for a dialog in its own pane.
- The place of a waiting dialog follows the permission mode. It was measured in the default mode and the accept-edits mode, where the dialog is in the lead's pane, and in the mode that skips permission prompts, where it is in the teammate's pane. Auto mode was not measured.
- A teammate starts with the lead's permission mode. If the lead skips permission prompts, every teammate skips them too.
- A lab session turns off agent view, so `claude agents`, `--bg`, and `/background` do not work in it. With agent view on, the left arrow on an empty prompt moves the session out of its tmux pane.
- After you interrupt the lead with Esc, the tab keeps `●` until the next turn ends, because `Stop` does not run on an interrupt.
- The tab's name relies on the `✳ ` that Claude Code puts before a session name. The layout removes that prefix and puts its own mark there. A different prefix would show beside the mark.
- Each report starts a new turn in the lead. With three teammates, the lead takes three short turns before its full reply.
- A teammate cannot start agents of its own.
- In the lead, Claude Code shows a working teammate as running, and its view of the teammate shows only the brief. The teammate's progress is in its own pane, and its report arrives in the lead's conversation.
- A worktree isolates by instruction. The teammate is told to work only in its worktree, and nothing stops it from editing the lead's checkout. Any other kind of `isolation` is refused.
- A teammate's branch stays after its worktree is destroyed, unless the lead's checkout already has all its commits. Delete the `lab/` branches that you no longer need.
- A skill that runs in a forked subagent still uses the 5-minute cache. So do Claude Code's own helper requests, such as compaction.
- A usage record is saved when the lead ends. A session that is killed from outside leaves none: run `claude-lab usage --save <session id>` within a day, while the meter figures are still in `/tmp`.
- The usage report finds a headless teammate through a note in `/tmp`, and a note lasts about a day. A report or a record that is made later lists the lead without those teammates. A session of the desktop app that stays open for days therefore saves a record without its first teammates.
- The estimate in a usage record uses the API's prices. The subscription's meter may weigh the tokens differently.
- Automatic dispatch depends on the model following `dispatch.md`. The tests used Haiku.
- A headless teammate cannot ask for permission. When the lead is in the default permission mode, a teammate's call that needs approval is refused. Use the accept-edits mode, auto mode, or the mode that skips permission prompts.
- A message does not interrupt a headless teammate: the teammate reads the message only after the tool call that it is running.
- The process of a headless teammate starts outside the Bash sandbox of the lead, as any process that a mod starts does.
- The desktop app lists a headless teammate as a background command, not as an agent. The task's output shows the first 200 characters of each tool result, and none of the teammate's thinking.
- A headless teammate that has reported ends as a stopped task, and its output ends with `[killed]`, because the mod stops its process once the report is in. The report is the sign that the teammate finished.
- When the process of a headless teammate ends by itself, Claude Code shows the warning "Prompt dropped by a hook" once. The mod drops Claude Code's own notice of that end, and tells Claude of the failure itself.
- A working headless teammate is lost when the lead's process ends, for example when the desktop app restarts. Its process ends after the turn that it is in. Its worktree is destroyed at the next session start in the same folder, and its branch stays. A session that the app starts in a worktree of its own keeps its teammates' worktrees inside that worktree.
- Headless teammates suit a session that stays open. A `claude -p` run ends after its turn, before a report can arrive, so do not load the mod for one.
- The desktop app's mode was tested with `claude` 2.1.337 and with the 2.1.334 and 2.1.335 that the app has bundled, started by hand with stream-json input and output. The tests read the task events that the app gets. The app's own list of background tasks and the steps in its environment editor were not tested.

## License

claude-lab is released under the [MIT license](LICENSE).
