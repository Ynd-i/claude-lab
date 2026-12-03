# claude-lab

An experimental launcher for the Claude Code CLI. It starts `claude` with extra settings, hooks, and mods for that one session. Your normal `claude` command and your `~/.claude` folder stay unchanged.

This project is unofficial and is not affiliated with Anthropic. It is a beta. It depends on two experimental Claude Code features, agent teams and mods. It was tested on Claude Code 2.1.334 on macOS with a Claude subscription.

## What a lab session changes

- **Every agent is a teammate.** On a Claude subscription, an ordinary subagent keeps its prompt cache for 5 minutes. A main conversation keeps its prompt cache for 1 hour. In a lab session, each `Agent` call starts a teammate. A teammate is a separate Claude Code process, so it counts as a main conversation. A mod refuses every other agent, such as a workflow's agents or a `/fork`.
- **A teammate's report arrives whole.** An `Agent` call returns at once, as in plain Claude Code, and the report arrives later as a message. Claude Code cuts that message at 4,000 characters. A lab session delivers the full report.
- **Teammates work in tmux panes.** `claude-lab ui` opens a tmux layout with the lead session on the left. A finished teammate moves to a background tmux window. The teammate returns to the layout when it gets more work. The number of teammates has no cap: when the lead's window is full, the oldest teammates move to background windows and keep working.
- **Claude splits work by default.** An addition to the system prompt tells Claude to give each independent piece of a request to its own teammate. A skill's own rules on agents win over that default.
- **`/run-block` runs a suggested command.** The command lists the shell code blocks of the latest reply in a pane. You pick a block with a number key and confirm before the block runs.
- **The status line gets a second row.** The row shows the session name, the cache lifetime, the pull request state, and the weekly usage.

## Requirements

- Claude Code 2.1.334 or later
- A Claude subscription
- tmux, jq, and bash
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

The layout runs on its own tmux server, named `claude-lab`. To look at a hidden teammate, press your tmux prefix and then the number of its window. To close the layout, run `/exit` in the lead session and confirm.

Start one lab session without the layout:

```bash
claude-lab
```

The launcher passes any other arguments to `claude`. Outside tmux, Claude Code opens the teammates in a separate tmux session named `claude-swarm`. Only `claude-lab ui` hides a finished teammate and brings it back.

## How it works

`bin/claude-lab` builds a settings object and passes it to `claude` with `--settings`. The launcher also passes two `--plugin-dir` folders and `--append-system-prompt`. The launcher writes nothing to `~/.claude`.

| File | What it does |
| --- | --- |
| `bin/claude-lab` | Starts `claude` with the lab settings. With `ui`, it first creates the tmux layout. |
| `dispatch.md` | The system prompt addition. It tells Claude when and how to dispatch teammates. |
| `guard-agent.sh` | A `PreToolUse` hook. It gives an unnamed `Agent` call a name, so the call starts a teammate. It refuses an `Agent` call from a teammate, and it refuses workflows. |
| `team-report.sh` | Hooks that keep each teammate's final answer for the `teammate-report` mod. |
| `mods/teammates-only` | A mod. It refuses every agent that is not a teammate, in the lead and in each teammate. |
| `mods/teammate-report` | A mod. It replaces an idle notification that cut a teammate's report with the full report. |
| `team-panes.sh` | Hooks that hide a finished teammate's pane, bring the pane back, make room for a new teammate, and close the layout when the lead exits. |
| `guard-tmux.sh` | A `PreToolUse` hook. It blocks a `tmux kill-*` command that has no `-L` or `-S`, because that command would close the layout. |
| `statusline.sh` | Prints your own status line and then the lab row. |
| `mods/run-block` | The `/run-block` command and its pane. |

[Design decisions](docs/decisions.md) gives the reason for each part and the measurement behind it.

## Check the mods and the hooks

```bash
claude plugin validate mods/run-block
claude plugin test mods/run-block
claude plugin validate mods/teammate-report
claude plugin test mods/teammate-report
claude plugin validate mods/teammates-only
claude plugin test mods/teammates-only
bash tests/team-report.test.sh
bash tests/team-panes.test.sh
```

## Limits

- The hooks depend on details that Claude Code does not document as stable. Two examples are the `agent_type` field in a teammate's hook input and the text of an idle notification. A Claude Code update can break the hooks.
- A teammate starts with the lead's permission mode. If the lead skips permission prompts, every teammate skips them too.
- A lab session turns off agent view, so `claude agents`, `--bg`, and `/background` do not work in it. With agent view on, the left arrow on an empty prompt moves the session out of its tmux pane.
- Each report starts a new turn in the lead. With three teammates, the lead takes three short turns before its full reply.
- A teammate cannot start agents of its own.
- An `Agent` call with `isolation` is refused. Claude Code starts that call as an ordinary subagent, not as a teammate. Each teammate therefore works in the lead's checkout.
- A skill that runs in a forked subagent still uses the 5-minute cache. So do Claude Code's own helper requests, such as compaction.
- Automatic dispatch depends on the model following `dispatch.md`. The tests used Haiku.

## License

claude-lab is released under the [MIT license](LICENSE).
