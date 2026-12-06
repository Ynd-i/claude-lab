import type { EngineInterface, Register } from 'claude-code'

// The Claude desktop app runs Claude Code with no terminal, so a lab session
// there has no tmux teammates, and an ordinary subagent gets the 5-minute
// prompt cache. A headless `claude -p` process is a main conversation, cached
// for an hour on a subscription. This mod runs each Agent call of the main
// conversation as one such process and owns its whole life: it answers the call
// once the process has started, submits the report whole as a new turn when the
// teammate reports, and stops the process with TaskStop.
// The process runs as a background Bash task of the lead, started through
// team-headless.sh. So the app lists the teammate under Background tasks, shows
// what it prints, and can stop it, which a process that the mod starts itself
// would not allow. The Agent answer names the task's output file, which the
// lead can read to see progress.
// SendMessage reaches a working teammate through its stdin. The process reads a
// file that the mod appends to: team-feed.sh feeds `tail -f` of that file into it, so
// the mod needs no pipe to a process it has started. The process prints one JSON
// line per event. team-headless.sh copies each line to a stream file, and the
// mod follows that file, to know when a message has entered the conversation and
// when a turn has ended. The last line of the file says how the task ended.
// A teammate ends when it reports, as a subagent does, and as a pane teammate
// of the lab does: docs/decisions.md gives the reasons. It has reported when its
// turn has ended and every line written to its stdin has entered.
// Only a session without a terminal is touched, and only the topmost one: a
// teammate, and a `claude -p` run that the lead starts from its shell, are left
// alone. Every other event passes on unchanged, so the tmux teammates of
// `claude-lab ui` are left alone even when this mod is loaded there.
// Each teammate gets a session id that the mod chooses, and the mod tells
// usage.sh the id and the name before the process starts, so that `claude-lab
// usage` finds the teammate. When the lead's conversation ends, the mod gives
// usage.sh the SessionEnd input that saves the usage record.
// The engine tells the model when a background task ends by itself. The mod
// tells the lead about that end itself, so it drops that notice. Of a task that
// the person stops in the app, the engine tells the lead at its next turn, and
// the mod says nothing.
// See dispatch-headless.md for what the model is told.

// The result of one turn of a teammate. A message that arrives while it only
// writes text makes a second turn, so one teammate can have several.
type Answer = { text: string | null; isError: boolean }

// One working teammate of this lead. A teammate that has reported or was
// stopped has left `team`.
type Teammate = {
  name: string // unique in the session, and the agentId the model uses
  worktree: string | null // its git worktree, when the call asked for one
  ended: 'stopped' | 'reported' | null // how it ended: a teammate that is stopped before its task exists starts none
  folder: string | null // its folder of team-headless.sh, holding the inbox and the stream; null until it exists
  inbox: string | null // the file its process reads as stdin; null until it exists
  taskId: string | null // the engine's id of its background task; null until it exists
  outputFile: string // where the engine writes what the task prints; empty until the task exists
  status: string | null // how its task ended, as the last line of the stream says; null until then
  labEnd: Promise<void> // settles when the follower has read that line
  sawLabEnd: () => void
  unread: number // lines in the inbox that the process has not taken yet, the brief included
  isIdle: boolean // its turn has ended and no message has entered since
  answers: Answer[] // the result of each turn that has ended
  kill: () => Promise<unknown> // ends its task, once the follower exists
}

type Call = {
  description: string
  prompt: string
  subagent_type?: string
  model?: string
  effort?: string
  isolation?: string
  agentId?: string
}

const team = new Map<string, Teammate>()

// Every name given out in this session. A name is not given twice: the report
// of a teammate that has left `team` can still be on its way, and a TaskStop
// that means it must not reach a later teammate.
const named = new Set<string>()

// The engine's id of every task whose end the mod tells the lead of itself. A
// notice of the engine about one of them is dropped, also after its teammate has
// left `team`.
const taskIds = new Set<string>()

// Reports that the lead did not take: it drops a prompt while a Stop stands.
// They ride along with the next prompt that enters, but not with a slash
// command, which the model may never read.
const unsent: string[] = []

// How many conversations of this session have ended. A report of an earlier
// conversation is not for the next one.
let conversationsEnded = 0

// The dispatch prompt, read at session start in a session this mod acts in. It
// is null everywhere else, which is how every hook knows to pass on.
let dispatch: string | null = null

const RULE = 'would run on the 5-minute prompt cache, which this session does not allow'
const NO_WORKFLOW = `Blocked: workflow agents ${RULE}. Run the same plan with teammates: one Agent call per agent the workflow would start, all in one message.`
const NO_NESTING = `Blocked: an agent started from here ${RULE}. Do the work yourself, or end with a note that it needs another teammate.`
const NO_FORK = `Blocked: a fork ${RULE}. Start a teammate with a complete brief instead: it sees none of this conversation.`
const NO_OBJECT = 'Blocked: a headless teammate reads plain text only. To stop it, use TaskStop with its name.'
const NO_INBOX = 'Blocked: this teammate is still starting. Send the message again.'
const NO_ISOLATION = 'Blocked: a teammate runs on this machine, so only isolation "worktree" is available. Call again with isolation "worktree" or without isolation.'
const CLOSING =
  'End with your result as your final answer. It is delivered to the caller automatically, so do not also send it as a message.'

// The inbox is written by one shell for each line. team-feed.sh gives it to the
// process as stdin. Full paths, because a shim can stand first on the user's PATH.
// A teammate that has ended has no inbox, and a late write must not make a new one.
const APPEND = '[ -f "$0" ] && /bin/cat >> "$0"'

// The most that is kept of what a process prints as no JSON.
const TAIL = 2000

// How long a stop waits for the last line of the stream.
const END_WAIT_MS = 5000

const STOP_WORDS = new Set(['a', 'an', 'and', 'the', 'of', 'for', 'in', 'on', 'to', 'with'])

// The first three words of the description, as guard-agent.sh names a teammate.
function slugOf(text: string): string {
  const words = text.toLowerCase().match(/[a-z0-9]+/g) ?? []
  return words.filter(word => !STOP_WORDS.has(word)).slice(0, 3).join('-').slice(0, 24).replace(/-+$/, '')
}

function nameFrom(call: Call): string {
  return slugOf(call.description || call.subagent_type || '') || 'agent'
}

// The working teammate that a call names. The model sometimes gives the
// description of the Agent call for the name, so the words are read as a name
// is made from them.
function teammateNamed(given: unknown): Teammate | undefined {
  return typeof given === 'string' ? (team.get(given) ?? team.get(slugOf(given))) : undefined
}

// The working teammate whose background task has this engine id.
function teammateOfTask(given: unknown): Teammate | undefined {
  return typeof given === 'string' ? [...team.values()].find(t => t.taskId === given) : undefined
}

// The task that the text of an engine notice names, when the mod tells of its end itself.
function ownTaskIn(text: string): string | undefined {
  const id = /<task-id>([^<]*)<\/task-id>/.exec(text)?.[1]?.trim()
  return id !== undefined && taskIds.has(id) ? id : undefined
}

function uniqueName(base: string): string {
  let name = base
  for (let n = 2; named.has(name); n += 1) name = `${base}-${n}`
  named.add(name)
  return name
}

function flagsFrom(call: Call): string[] {
  return [
    ...(call.model ? ['--model', call.model] : []),
    ...(call.effort ? ['--effort', call.effort] : []),
    ...(call.subagent_type && call.subagent_type !== 'general-purpose' ? ['--agent', call.subagent_type] : []),
  ]
}

function worktreeBrief(path: string): string {
  return `Work only in the git worktree at ${path}. It is on its own branch, lab/${path.slice(path.lastIndexOf('/') + 1)}, and starts at the commit that the lead has checked out. Change into that folder first, and read and edit only files under it. Commit your work on that branch before you finish. Name the branch in your final answer.`
}

// The repository of this mod, two folders above it: mods/headless-teammates.
function labOf(pluginRoot: string): string {
  return pluginRoot.slice(0, pluginRoot.lastIndexOf('/mods/'))
}

// A path in a command line for a shell, which may hold spaces or a quote.
function quote(path: string): string {
  return `'${path.replaceAll("'", `'\\''`)}'`
}

// The script that makes the folder of a teammate, runs its process, and removes the folder.
function headlessScript($: EngineInterface): string {
  return `${labOf($.plugin.root)}/team-headless.sh`
}

// The pid of the lead's claude process.
async function leadPid($: EngineInterface): Promise<string> {
  return (await $.process.hookEnv()).CLAUDE_PID ?? ''
}

// team-worktree.sh names a lead's worktrees after the pid of its claude process.
// A checkout of a large repository can take minutes, so the script gets the
// longest time that a mod's command may run.
async function worktreeScript($: EngineInterface, args: readonly string[]): Promise<string> {
  const done = await $.process.run(['/bin/bash', `${labOf($.plugin.root)}/team-worktree.sh`, ...args], {
    env: { CLAUDE_LAB_PID: await leadPid($) },
    timeoutMs: 600_000,
  })
  if (done.exitCode !== 0) throw new Error(done.stderr.trim() || `team-worktree.sh ${args[0]} failed`)
  return done.stdout.trim()
}

// Runs usage.sh, which only reports: a failure of it never stops a teammate or a hook.
async function usageScript($: EngineInterface, args: readonly string[], stdin?: string): Promise<void> {
  await $.process.run(['/bin/bash', `${labOf($.plugin.root)}/usage.sh`, ...args], { stdin, timeoutMs: 5000 }).catch(() => undefined)
}

// The lead's own binary, so a teammate runs the same version, and no `claude`
// has to be on the PATH of an app that bundles its own.
async function leadExecutable($: EngineInterface): Promise<string> {
  const found = await $.process.run(['/bin/ps', '-o', 'comm=', '-p', await leadPid($)])
  return found.stdout.trim() || 'claude'
}

// Never looser than the lead: a teammate gets the mode the lead has now.
async function leadMode($: EngineInterface): Promise<string> {
  const { value } = await $.state.get({ plugin: 'engine', key: 'mode' })
  return value ?? 'default'
}

// A teammate starts in a clean environment, so that it uses the CLI's own
// login and not whatever the app that started the lead has set.
// ANTHROPIC_MODEL is the lead's model. A headless session takes its model from
// --model, then from its agent's definition, then from this variable, so a
// teammate inherits the lead's model exactly where a subagent would.
// CLAUDE_LAB_LEAD keeps this mod out of the teammate: see the gate.
async function cleanEnv($: EngineInterface): Promise<string[]> {
  const [home, user, shell, lang, tmpdir, path, config, model, lead] = await Promise.all([
    $.env.get('HOME'),
    $.env.get('USER'),
    $.env.get('SHELL'),
    $.env.get('LANG'),
    $.env.get('TMPDIR'),
    $.env.get('PATH'),
    $.env.get('CLAUDE_CONFIG_DIR'),
    $.session.model(),
    leadPid($),
  ])
  const set = {
    HOME: home,
    USER: user,
    LOGNAME: user,
    SHELL: shell,
    LANG: lang,
    TMPDIR: tmpdir,
    PATH: path,
    CLAUDE_CONFIG_DIR: config,
    ANTHROPIC_MODEL: model || undefined,
    CLAUDE_LAB_LEAD: lead,
  }
  return Object.entries(set).flatMap(([key, value]) => (value === undefined ? [] : [`${key}=${value}`]))
}

async function argvOf($: EngineInterface, call: Call, sessionId: string): Promise<string[]> {
  const [exe, mode, env] = await Promise.all([leadExecutable($), leadMode($), cleanEnv($)])
  return [
    '/usr/bin/env',
    '-i',
    ...env,
    exe,
    '-p',
    '--input-format',
    'stream-json',
    '--output-format',
    'stream-json',
    '--verbose',
    '--replay-user-messages',
    '--session-id',
    sessionId,
    ...flagsFrom(call),
    '--permission-mode',
    mode,
    '--plugin-dir',
    `${labOf($.plugin.root)}/mods/teammates-only`,
    // No agent at all: with agent teams on in the user's settings, a named Agent
    // call would start an in-process teammate, which teammates-only lets through.
    '--disallowedTools',
    'Workflow',
    'Agent',
  ]
}

// One line of the process's stdin, as a user message.
function userLine(text: string): string {
  return `${JSON.stringify({ type: 'user', message: { role: 'user', content: text } })}\n`
}

// The folder of a teammate, holding an inbox with the brief as its first line.
async function prepareFolder($: EngineInterface, cwd: string, lead: string, argv: readonly string[], brief: string): Promise<string> {
  const made = await $.process.run(['/bin/bash', headlessScript($), 'prepare', cwd, lead, ...argv], { stdin: userLine(brief), timeoutMs: 5000 })
  if (made.exitCode !== 0) throw new Error(made.stderr.trim() || `making the folder failed (exit ${made.exitCode})`)
  return made.stdout.trim()
}

async function appendLine($: EngineInterface, inbox: string, line: string): Promise<void> {
  const appended = await $.process.run(['/bin/sh', '-c', APPEND, inbox], { stdin: line, timeoutMs: 5000 })
  if (appended.exitCode !== 0) throw new Error(appended.stderr.trim() || `exit ${appended.exitCode}`)
}

// A folder never outlives its teammate.
async function discardFolder($: EngineInterface, t: Teammate): Promise<void> {
  if (t.folder) await $.process.run(['/bin/bash', headlessScript($), 'discard', t.folder], { timeoutMs: 5000 }).catch(() => undefined)
}

// A teammate has reported when its turn has ended and every line written to its
// stdin has entered. From that instant it has left `team`, so a later message or
// stop for its name passes on, and its process is ended. run goes on when that
// has ended.
function reportIfDone(t: Teammate): void {
  if (t.ended !== null || !t.isIdle || t.unread !== 0) return
  t.ended = 'reported'
  team.delete(t.name)
  void t.kill().catch(() => undefined)
}

// What one full line of stdout means for the teammate. The answer is the text
// to keep when the line is printed text and no JSON object.
function readLine(t: Teammate, line: string): string {
  if (line.trim() === '') return ''
  let event: { type?: unknown; isReplay?: unknown; is_error?: unknown; result?: unknown; status?: unknown } | undefined
  try {
    const parsed: unknown = JSON.parse(line)
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) event = parsed
  } catch {}
  if (!event) return `${line}\n`
  if (event.type === 'user' && event.isReplay === true) {
    t.unread -= 1
    t.isIdle = false
  } else if (event.type === 'result') {
    t.answers.push({ text: typeof event.result === 'string' ? event.result : null, isError: event.is_error === true })
    t.isIdle = true
    reportIfDone(t)
  } else if (event.type === 'lab_end') {
    t.status = String(event.status)
    t.sawLabEnd()
  }
  return ''
}

// What the lead is told. A teammate that reported has answered, and the mod
// ended its task. A task that ended by itself before that has failed, and what
// it printed says why.
function outcomeOf(t: Teammate, text: string, failure: Error | null) {
  const answered = t.answers.flatMap(answer => (answer.text === null ? [] : [answer.text])).join('\n\n')
  if (t.ended === 'reported') {
    const last = t.answers.at(-1)
    if (last && !last.isError && last.text !== null) return { report: answered, why: '', printed: '' }
    return { report: null, why: last?.isError ? 'its turn ended in an error' : 'its turn ended with no text', printed: answered }
  }
  const why = t.status !== null ? `exit ${t.status}` : `could not follow it: ${failure?.message ?? 'its stream ended before its task did'}`
  return { report: null, why, printed: answered || text.trim().slice(-TAIL) }
}

// Destroys the teammate's worktree. team-worktree.sh first commits what the
// teammate left uncommitted on its branch. The answer is a sentence for the
// lead when the worktree stays, else nothing.
async function removeWorktree($: EngineInterface, t: Teammate): Promise<string> {
  if (!t.worktree) return ''
  return worktreeScript($, ['destroy', t.worktree]).then(
    () => '',
    error => ` Its worktree could not be destroyed and stays at ${t.worktree}: ${error instanceof Error ? error.message : String(error)}`,
  )
}

// Stops the teammate's task. The engine ends the whole process tree but answers
// before it is gone, and the script writes the last line of the stream once it
// is. So this waits for the follower to read that line, for a while at most.
async function endTask($: EngineInterface, t: Teammate): Promise<void> {
  if (t.taskId !== null && t.status === null) await $.tool.call({ tool: 'TaskStop', task_id: t.taskId }).catch(() => undefined)
  const waiting = new AbortController()
  await Promise.race([t.labEnd, $.clock.sleep(END_WAIT_MS, { signal: waiting.signal }).catch(() => undefined)])
  waiting.abort()
}

// Follows the stream of the teammate's task until its last line, and reads what
// each line means. Text that is no JSON object is kept, and so is why the
// follower failed, when it did. t.kill is set at once: it ends the task, and the
// follower after it.
async function follow($: EngineInterface, t: Teammate): Promise<{ text: string; failure: Error | null }> {
  let err = ''
  let text = ''
  let unfinished = ''
  let failure: Error | null = null
  try {
    const stream = $.process.spawn({ argv: ['/usr/bin/tail', '-n', '+1', '-f', `${t.folder}/stream`] })
    const ended = { code: null, signal: 'SIGTERM' } as const
    let killing: Promise<void> | undefined
    t.kill = () => (killing ??= endTask($, t).then(() => stream.return(ended)).then(() => undefined))
    for (;;) {
      const piece = await stream.next()
      if (piece.done) {
        if (t.status === null) failure = new Error(err.trim() || 'its stream ended before its task did')
        break
      }
      if (piece.value.stream === 'stderr') {
        err = (err + piece.value.text).slice(-TAIL)
        continue
      }
      // A line can arrive in pieces.
      const lines = (unfinished + piece.value.text).split('\n')
      unfinished = lines.pop() ?? ''
      for (const line of lines) text = (text + readLine(t, line)).slice(-TAIL)
      if (t.status !== null) {
        await stream.return(ended)
        break
      }
    }
  } catch (error) {
    failure = error instanceof Error ? error : new Error(String(error))
  }
  text = (text + readLine(t, unfinished)).slice(-TAIL)
  return { text, failure }
}

// Follows the teammate's task until it ends. Then the teammate ends: it leaves
// `team`, its folder and worktree are removed, and what it reported is
// submitted. A teammate that was stopped meanwhile has left `team` already, and
// says nothing.
async function run($: EngineInterface, t: Teammate): Promise<void> {
  const conversation = conversationsEnded
  const { text, failure } = await follow($, t)
  if (t.ended === 'stopped') return
  team.delete(t.name)
  // Waits for the end that reportIfDone asked for, as a stop waits for its own.
  // A task that the follower lost is ended too.
  if (t.ended === 'reported' || t.status === null) await t.kill().catch(() => undefined)
  // The person stopped the task in the app, with no call of the mod. The mod
  // says nothing then, so a notice of the engine about this task passes: it
  // comes when another signal ended the task.
  const isStoppedInApp = t.ended === null && t.status === 'stopped'
  if (isStoppedInApp && t.taskId !== null) taskIds.delete(t.taskId)
  const outcome = outcomeOf(t, text, failure)
  await discardFolder($, t)
  // The worktree goes before the lead hears of the report, so the branch that
  // the report names has all the teammate's work by then.
  const kept = await removeWorktree($, t)
  // Claude Code tells the lead of that stop itself, at the lead's next turn.
  if (isStoppedInApp || conversation !== conversationsEnded) return
  const told =
    outcome.report !== null
      ? `Teammate "${t.name}" finished.${kept} Its report, in full:\n\n${outcome.report}`
      : `Teammate "${t.name}" failed (${outcome.why}).${kept}${outcome.printed ? ` What it printed:\n\n${outcome.printed}` : ` Its output is in ${t.outputFile}.`}`
  // A dropped prompt resolves, and a lead that has ended rejects.
  const sent = await $.prompt.submit({ text: told }).catch(() => ({ drop: 'the session ended' }))
  if (sent.drop !== undefined && conversation === conversationsEnded) unsent.push(told)
}

// Stops the teammate: it leaves `team`, its task ends, and its folder and
// worktree are removed once the process is gone, because a process that still
// writes would leave the worktree dirty. The answer is removeWorktree's.
async function end($: EngineInterface, t: Teammate): Promise<string> {
  team.delete(t.name)
  t.ended = 'stopped'
  await t.kill().catch(() => undefined)
  await discardFolder($, t)
  return removeWorktree($, t)
}

// Ends a teammate whose task started after it was stopped, after its session
// ended, or after its call was interrupted. Whoever stopped it removed what
// existed then: this removes the rest, once the task is gone.
async function abandon($: EngineInterface, t: Teammate): Promise<void> {
  team.delete(t.name)
  t.ended = 'stopped'
  const following = follow($, t)
  await t.kill().catch(() => undefined)
  await following
  await discardFolder($, t)
  await removeWorktree($, t)
}

async function startTeammate($: EngineInterface, call: Call, signal: AbortSignal) {
  if (call.agentId) return { deny: NO_NESTING }
  if (call.subagent_type === 'fork') return { deny: NO_FORK }
  if (call.isolation && call.isolation !== 'worktree') return { deny: NO_ISOLATION }
  let sawLabEnd = () => {}
  const labEnd = new Promise<void>(resolve => (sawLabEnd = resolve))
  const t: Teammate = {
    name: uniqueName(nameFrom(call)),
    worktree: null,
    ended: null,
    folder: null,
    inbox: null,
    taskId: null,
    outputFile: '',
    status: null,
    labEnd,
    sawLabEnd,
    unread: 1,
    isIdle: false,
    answers: [],
    kill: async () => {},
  }
  // The name is taken, and the teammate is working, before anything waits: the
  // calls of one message run together.
  team.set(t.name, t)
  let brief = call.prompt
  if (call.isolation === 'worktree') {
    try {
      t.worktree = await worktreeScript($, ['create', await $.session.cwd(), t.name])
    } catch (error) {
      team.delete(t.name)
      return { deny: `Blocked: the teammate could not start: ${error instanceof Error ? error.message : String(error)}` }
    }
    // The session can end while the worktree is made, and then nobody is left
    // to stop a teammate that starts now. The person can interrupt the call,
    // and then the lead never learns the name of a teammate that starts now.
    const isGone = team.get(t.name) !== t
    if (isGone || signal.aborted) {
      team.delete(t.name)
      await removeWorktree($, t)
      return { deny: `Blocked: ${isGone ? 'the session ended' : 'the call was interrupted'} before the teammate could start.` }
    }
    brief = `${brief}\n\n${worktreeBrief(t.worktree)}`
  }
  try {
    const sessionId = crypto.randomUUID()
    await usageScript($, ['--teammate', await $.session.id(), sessionId, t.name])
    const argv = await argvOf($, call, sessionId)
    const cwd = t.worktree ?? (await $.session.cwd())
    // team-feed.sh ends the process when this lead is gone.
    t.folder = await prepareFolder($, cwd, await leadPid($), argv, `${brief}\n\n${CLOSING}`)
    t.inbox = `${t.folder}/inbox`
    const started = await $.tool.call({
      tool: 'Bash',
      command: `/bin/bash ${quote(headlessScript($))} run ${quote(t.folder)}`,
      run_in_background: true,
      description: `teammate ${t.name}`,
      // As a process that the mod starts itself runs. The teammate's own
      // session has the sandbox that its settings give it.
      dangerouslyDisableSandbox: true,
    })
    if (started.deny !== undefined) throw new Error(started.deny)
    const { backgroundTaskId, backgroundOutputPath }: { backgroundTaskId?: string; backgroundOutputPath?: string } = started.result ?? {}
    if (!backgroundTaskId) throw new Error(started.text || 'the Bash call started no background task')
    t.taskId = backgroundTaskId
    t.outputFile = backgroundOutputPath ?? ''
    taskIds.add(backgroundTaskId)
  } catch (error) {
    team.delete(t.name)
    await discardFolder($, t)
    await removeWorktree($, t)
    return { deny: `Blocked: the teammate could not start: ${error instanceof Error ? error.message : String(error)}` }
  }
  // As above, for what can happen while the task starts. A teammate that was
  // stopped meanwhile has its task stopped again.
  const isGone = team.get(t.name) !== t
  if (isGone || signal.aborted) {
    await abandon($, t)
    return { deny: `Blocked: ${isGone ? 'the teammate was stopped or the session ended' : 'the call was interrupted'} before the teammate could start.` }
  }
  void run($, t)
  return {
    result: { status: 'async_launched', agentId: t.name, description: call.description, prompt: call.prompt, outputFile: t.outputFile, canContinueAgent: false },
    // The engine's text for this result does not name the output file.
    context: t.outputFile ? [`Teammate "${t.name}" prints one line for each step to ${t.outputFile}. Read that file to see what it is doing.`] : [],
  }
}

// The message goes to the process as a line of stdin. `unread` counts it before
// the write is awaited: a result that arrives meanwhile is then no report, and
// the message is not lost.
async function sendMessage($: EngineInterface, t: Teammate, message: unknown) {
  if (typeof message !== 'string') return { deny: NO_OBJECT }
  if (t.inbox === null) return { deny: NO_INBOX }
  t.unread += 1
  try {
    await appendLine($, t.inbox, userLine(`A message from your caller arrived while you work:\n\n${message}`))
  } catch (error) {
    t.unread -= 1
    reportIfDone(t)
    return { deny: `Blocked: the message could not be written for "${t.name}": ${error instanceof Error ? error.message : String(error)}` }
  }
  return {
    result: {
      success: true,
      message: `Sent to "${t.name}". It reads the message after the tool call it is running, or after its turn when it is only writing.`,
    },
  }
}

async function stopTeammate($: EngineInterface, t: Teammate) {
  const kept = await end($, t)
  return { result: { message: `Stopped teammate "${t.name}".${kept}`, task_id: t.name, task_type: 'teammate' } }
}

// The gate. The mod acts in a session without a terminal, unless another
// headless lead is above it. CLAUDE_LAB_LEAD names that lead by its pid: this
// process sets it for everything it starts, and a teammate starts with it. So
// a teammate, and a `claude -p` run that the lead starts from its shell, are
// left alone, while this session finds its own pid again after a /clear.
async function isLead($: EngineInterface, isInteractive: boolean): Promise<boolean> {
  if (isInteractive) return false
  const [above, own] = await Promise.all([$.env.get('CLAUDE_LAB_LEAD'), leadPid($)])
  if (above !== undefined && above !== own) return false
  await $.env.set('CLAUDE_LAB_LEAD', own)
  return true
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    const started = await next(e)
    if (await isLead($, e.isInteractive)) {
      dispatch = await $.fs.read(`${labOf($.plugin.root)}/dispatch-headless.md`)
      // A lead that ended without its session.end hook left worktrees behind.
      void $.process.run(['/bin/bash', `${labOf($.plugin.root)}/team-worktree.sh`, 'sweep', e.cwd]).catch(() => undefined)
    }
    return started
  })

  on('prompt.compose', async ($, e, next) => {
    const composed = await next(e)
    if (dispatch === null) return composed
    return { sections: [...composed.sections, { id: 'headless-teammates:dispatch', text: dispatch, scope: 'session' }] }
  })

  // tool.run fires once the call is allowed, so settings PreToolUse hooks and
  // permission rules decide before a teammate starts; tool.call answers ahead of them.
  on('tool.run', { tool: 'Agent' }, ($, e, next) => (dispatch === null ? next(e) : startTeammate($, e as Call, next.signal))).catch(
    ($, e, next) => (next.called ? next(e) : { deny: `Blocked: the headless-teammates mod could not start this agent: ${next.error.message ?? next.error.kind}` }),
  )

  on('prompt.submit', async ($, e, next) => {
    const ended = dispatch !== null && e.origin?.kind === 'task-notification' ? ownTaskIn(e.text) : undefined
    if (ended !== undefined) {
      // The task has ended. A teammate that still waits for the last line of
      // its stream gets none: its script ended without it. It leaves `team`,
      // as before every stop, its follower is ended, and it is reported as failed.
      const t = teammateOfTask(ended)
      if (t) {
        team.delete(t.name)
        void t.kill().catch(() => undefined)
      }
      return { drop: 'the headless-teammates mod reports the end of this teammate itself' }
    }
    if (dispatch === null || unsent.length === 0 || e.command) return next(e)
    const waiting = unsent.splice(0)
    const entered = await next({ ...e, context: [...(e.context ?? []), ...waiting] })
    if (entered.drop !== undefined) unsent.unshift(...waiting)
    return entered
  })

  on('tool.call', { tool: 'Workflow' }, ($, e, next) => (dispatch === null ? next(e) : { deny: NO_WORKFLOW }))

  // tool.run, as for Agent: a message is written once the call is allowed.
  on('tool.run', { tool: 'SendMessage' }, ($, e, next) => {
    const t = teammateNamed(e.to)
    return dispatch === null || !t ? next(e) : sendMessage($, t, e.message)
  })

  on('tool.call', { tool: 'TaskStop' }, ($, e, next) => {
    const given = e.task_id ?? e.shell_id
    const t = teammateNamed(given) ?? teammateOfTask(given)
    return dispatch === null || !t ? next(e) : stopTeammate($, t)
  })

  on('session.end', async ($, e, next) => {
    if (dispatch !== null) {
      conversationsEnded += 1
      unsent.length = 0
      await Promise.all([...team.values()].map(t => end($, t)))
      // As the launcher's SessionEnd hook does in the CLI, usage.sh saves the
      // record of the conversation that ends. Its transcript is named after its id.
      const { transcriptPath } = await $.session.info()
      if (transcriptPath !== '') {
        const folder = transcriptPath.slice(0, transcriptPath.lastIndexOf('/'))
        await usageScript($, ['--hook'], JSON.stringify({ hook_event_name: 'SessionEnd', transcript_path: `${folder}/${e.sessionId}.jsonl` }))
      }
    }
    return next(e)
  })
}
