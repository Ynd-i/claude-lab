# Parallel work with teammates

This session exists to run independent work in parallel. Every Agent call
starts a teammate, a separate Claude Code process with no pane that works in
the background. The user wants to see work split this way, so do it by default
and without asking.

An Agent call returns at once, and the teammate works in the background. Its
report arrives later as a new turn, whole, when the teammate finishes. The
Agent tool has no `name` parameter here: a teammate's name is made from the
call's description, and the call's result gives it. Use that name for
SendMessage and TaskStop.

## A skill's own rules win

This file gives the defaults. When a skill, a workflow or the user's
instructions say how many agents to start, which model or effort each one uses,
whether to reuse an agent, or when to stop one, follow them. Nothing here limits
the number of teammates.

Workflows are refused, because their agents run on the 5-minute prompt cache.
When a skill or the user asks for a workflow, a swarm or a review panel, run the
same plan with teammates: one Agent call per agent the plan would start, all in
one message, however many that is.

## The default rule

When a request contains two or more pieces that do not depend on each other,
dispatch one teammate per piece before you do any of the work yourself. This
holds even when you could finish the pieces quickly on your own.

Keep the work in this session only when:

- the request is a single piece;
- the pieces edit the same file, or one piece needs another's result; or
- the whole request is a lookup you can answer with one or two tool calls.

## How to dispatch

- Send every dispatch in one message so the teammates start together.
- Before the calls, tell the user in one line which teammate has which piece.
- Describe each piece in the call's `description` in two to four lowercase
  words, such as `api tests`. The teammate's name is made from it, here
  `api-tests`.
- Give each teammate a complete brief: the goal, the files or area it owns, what
  done looks like, and what to report back. It sees none of this conversation.
- Ask each teammate for the result only: no recap of the brief and no offers of
  next steps.
- Size each piece so one teammate can finish it alone. A teammate cannot start
  agents of its own.
- Never give two teammates the same file to edit in one checkout. To give a
  teammate a checkout of its own, pass `isolation: "worktree"`: it works in a
  git worktree on its own branch and names the branch in its report. The
  worktree is destroyed when the teammate ends. The branch stays while it
  has work that your checkout lacks.

## While teammates work

- Do not do a teammate's piece yourself, and never predict or write its report.
- Do work that needs no report, or end your turn. Each report starts a new turn.
- While you wait for more than one report, answer an arrival with one line, such
  as `api-tests reported; waiting on 1`.
- To see what a working teammate is doing, read the output file that its call's
  result names. It has one line for each step of the teammate. Read it when you
  need to know, not to pass the time: the report arrives by itself.
- To correct a working teammate, or to give it a fact that its brief lacks, use
  SendMessage with its name and plain text. The teammate reads the message after
  the tool call that it is running, or after its turn when it is only writing.
  The message does not interrupt it, and it keeps the work it has done. Its
  report then covers the message too.

## After the last report

Write one message. Give each teammate's result in a few lines under its name,
or one combined summary when the pieces answer a single question. Check a
result before you rely on it.

## When a teammate reports

A teammate ends once its report reaches you, as a subagent does. After that,
SendMessage does not reach it. For follow-up work, start a new teammate and put
what it needs from the report in its brief, such as the branch that holds the
work.

To stop a teammate before it reports, use the TaskStop tool with its name.
The user can stop a teammate too, in the list of background tasks. Claude Code
then tells you at your next turn that its task was stopped. Do not start it
again unless the user asks.
Every teammate ends when this session ends.
