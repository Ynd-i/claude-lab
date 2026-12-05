import type { EngineInterface, ProcessSpawnResult, Register } from 'claude-code'

// The Claude desktop app runs Claude Code with no terminal, so a lab session
// there has no tmux teammates, and an ordinary subagent gets the 5-minute
// prompt cache. A headless `claude -p` process is a main conversation, cached
// for an hour on a subscription. This mod runs each Agent call of the main
// conversation as one such process and owns its whole life: it answers the call
// at once, submits the report whole as a new turn when the teammate reports, and
// stops the process with TaskStop.
// SendMessage reaches a working teammate through its stdin. The process reads a
// file that the mod appends to: a shell feeds `tail -f` of that file into it, so
// the mod needs no pipe to a process it has started. The process prints one JSON
// line per event, and the mod follows them to know when a message has entered
// the conversation and when a turn has ended.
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
// See dispatch-headless.md for what the model is told.

// The result of one turn of a teammate. A message that arrives while it only
// writes text makes a second turn, so one teammate can have several.
type Answer = { text: string | null; isError: boolean }

// One working teammate of this lead. A teammate that has reported or was
// stopped has left `team`.
type Teammate = {
  name: string // unique in the session, and the agentId the model uses
  worktree: string | null // its git worktree, when the call asked for one
  ended: 'stopped' | 'reported' | null // how it ended: a teammate that is stopped before its process exists starts none
  inbox: string | null // the file its process reads as stdin; null until it exists
  unread: number // lines in the inbox that the process has not taken yet, the brief included
  isIdle: boolean // its turn has ended and no message has entered since
  answers: Answer[] // the result of each turn that has ended
  kill: () => Promise<unknown> // ends its process, once that exists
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

// Each of these runs in one shell that gets the inbox as its first argument.
// Absolute paths, because a shim named `tail` can stand first on the user's PATH
// and `pkill -x tail` would miss it. FEED gives the process the inbox as stdin,
// and ends the `tail` when the process ends by itself.
const FEED = '/usr/bin/tail -n +1 -f "$0" | { "$@"; code=$?; /usr/bin/pkill -P $$ -x tail; exit "$code"; }'
const MAKE_INBOX = 'f=$(/usr/bin/mktemp "${TMPDIR:-/tmp}/claude-lab-inbox.XXXXXX") && /bin/cat > "$f" && printf %s "$f"'
// A teammate that has ended has no inbox, and a late write must not make a new one.
const APPEND = '[ -f "$0" ] && /bin/cat >> "$0"'

// The most that is kept of what a process prints to stderr or as no JSON.
const TAIL = 2000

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

// A file that the process reads as stdin, holding the brief as its first line.
async function makeInbox($: EngineInterface, brief: string): Promise<string> {
  const made = await $.process.run(['/bin/sh', '-c', MAKE_INBOX], { stdin: userLine(brief), timeoutMs: 5000 })
  if (made.exitCode !== 0) throw new Error(made.stderr.trim() || `making the inbox failed (exit ${made.exitCode})`)
  return made.stdout.trim()
}

async function appendLine($: EngineInterface, inbox: string, line: string): Promise<void> {
  const appended = await $.process.run(['/bin/sh', '-c', APPEND, inbox], { stdin: line, timeoutMs: 5000 })
  if (appended.exitCode !== 0) throw new Error(appended.stderr.trim() || `exit ${appended.exitCode}`)
}

// An inbox never outlives its teammate.
async function removeInbox($: EngineInterface, t: Teammate): Promise<void> {
  if (t.inbox) await $.process.run(['/bin/rm', '-f', t.inbox], { timeoutMs: 5000 }).catch(() => undefined)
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
  let event: { type?: unknown; isReplay?: unknown; is_error?: unknown; result?: unknown } | undefined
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
  }
  return ''
}

// What the lead is told. A teammate that reported has answered, and the mod
// ended its process. A process that ended by itself before that has failed, and
// what it printed says why.
function outcomeOf(t: Teammate, err: string, text: string, finish: ProcessSpawnResult | Error) {
  const answered = t.answers.flatMap(answer => (answer.text === null ? [] : [answer.text])).join('\n\n')
  if (t.ended === 'reported') {
    const last = t.answers.at(-1)
    if (last && !last.isError && last.text !== null) return { report: answered, why: '', printed: '' }
    return { report: null, why: last?.isError ? 'its turn ended in an error' : 'its turn ended with no text', printed: answered }
  }
  const why = finish instanceof Error ? `could not run: ${finish.message}` : finish.code === null ? `ended by ${finish.signal}` : `exit ${finish.code}`
  return { report: null, why, printed: answered || `${err}\n${text}`.trim().slice(-TAIL) }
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

// Runs the teammate's process on its brief and follows what it prints until the
// process ends. Then the teammate ends: it leaves `team`, its inbox and worktree
// are removed, and what it reported is submitted. A teammate that was stopped
// meanwhile has left `team` already, and says nothing.
async function run($: EngineInterface, t: Teammate, call: Call, brief: string): Promise<void> {
  const conversation = conversationsEnded
  let err = ''
  let text = ''
  let unfinished = ''
  let finish: ProcessSpawnResult | Error
  try {
    const sessionId = crypto.randomUUID()
    await usageScript($, ['--teammate', await $.session.id(), sessionId, t.name])
    const argv = await argvOf($, call, sessionId)
    const cwd = t.worktree ?? (await $.session.cwd())
    t.inbox = await makeInbox($, brief)
    if (t.ended) return removeInbox($, t)
    const stream = $.process.spawn({ argv: ['/bin/sh', '-c', FEED, t.inbox, ...argv], cwd })
    t.kill = () => stream.return({ code: null, signal: 'SIGTERM' })
    for (;;) {
      const piece = await stream.next()
      if (piece.done) {
        finish = piece.value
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
    }
  } catch (error) {
    finish = error instanceof Error ? error : new Error(String(error))
  }
  if (t.ended === 'stopped') return
  // Waits for the end that reportIfDone asked for, as a stop waits for its own.
  if (t.ended === 'reported') await t.kill().catch(() => undefined)
  text = (text + readLine(t, unfinished)).slice(-TAIL)
  team.delete(t.name)
  const outcome = outcomeOf(t, err, text, finish)
  await removeInbox($, t)
  // The worktree goes before the lead hears of the report, so the branch that
  // the report names has all the teammate's work by then.
  const kept = await removeWorktree($, t)
  if (conversation !== conversationsEnded) return
  const told =
    outcome.report !== null
      ? `Teammate "${t.name}" finished.${kept} Its report, in full:\n\n${outcome.report}`
      : `Teammate "${t.name}" failed (${outcome.why}).${kept}${outcome.printed ? ` What it printed:\n\n${outcome.printed}` : ''}`
  // A dropped prompt resolves, and a lead that has ended rejects.
  const sent = await $.prompt.submit({ text: told }).catch(() => ({ drop: 'the session ended' }))
  if (sent.drop !== undefined && conversation === conversationsEnded) unsent.push(told)
}

// Stops the teammate: it leaves `team`, its process ends, and its inbox and
// worktree are removed once the process is gone, because a process that still
// writes would leave the worktree dirty. The answer is removeWorktree's.
async function end($: EngineInterface, t: Teammate): Promise<string> {
  team.delete(t.name)
  t.ended = 'stopped'
  await t.kill().catch(() => undefined)
  await removeInbox($, t)
  return removeWorktree($, t)
}

async function startTeammate($: EngineInterface, call: Call, signal: AbortSignal) {
  if (call.agentId) return { deny: NO_NESTING }
  if (call.subagent_type === 'fork') return { deny: NO_FORK }
  if (call.isolation && call.isolation !== 'worktree') return { deny: NO_ISOLATION }
  const t: Teammate = { name: uniqueName(nameFrom(call)), worktree: null, ended: null, inbox: null, unread: 1, isIdle: false, answers: [], kill: async () => {} }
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
  void run($, t, call, `${brief}\n\n${CLOSING}`)
  return {
    result: { status: 'async_launched', agentId: t.name, description: call.description, prompt: call.prompt, outputFile: '', canContinueAgent: false },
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
    const t = teammateNamed(e.task_id ?? e.shell_id)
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
