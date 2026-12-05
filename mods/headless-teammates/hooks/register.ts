import type { EngineInterface, ProcessSpawnResult, Register } from 'claude-code'

// The Claude desktop app runs Claude Code with no terminal, so a lab session
// there has no tmux teammates, and an ordinary subagent gets the 5-minute
// prompt cache. A headless `claude -p` process is a main conversation, cached
// for an hour on a subscription. This mod runs each Agent call of the main
// conversation as one such process and owns its whole life: it answers the call
// at once, submits the report whole as a new turn when the process ends, and
// stops the process with TaskStop.
// A teammate ends when it reports, as a subagent does, and as a pane teammate
// of the lab does: docs/decisions.md gives the reasons.
// Only a session without a terminal is touched, and only the topmost one: a
// teammate, and a `claude -p` run that the lead starts from its shell, are left
// alone. Every other event passes on unchanged, so the tmux teammates of
// `claude-lab ui` are left alone even when this mod is loaded there.
// Each teammate gets a session id that the mod chooses, and the mod tells
// usage.sh the id and the name before the process starts, so that `claude-lab
// usage` finds the teammate. When the lead's conversation ends, the mod gives
// usage.sh the SessionEnd input that saves the usage record.
// See dispatch-headless.md for what the model is told.

// One working teammate of this lead. A teammate that has reported or was
// stopped has left `team`.
type Teammate = {
  name: string // unique in the session, and the agentId the model uses
  worktree: string | null // its git worktree, when the call asked for one
  isStopped: boolean // a teammate that is stopped before its process exists starts none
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
const NO_MESSAGE =
  'Blocked: this teammate is still working, and a message does not reach it. It ends when it reports. Put follow-up work in the brief of a new teammate.'
const NO_ISOLATION = 'Blocked: a teammate runs on this machine, so only isolation "worktree" is available. Call again with isolation "worktree" or without isolation.'
const CLOSING =
  'End with your result as your final answer. It is delivered to the caller automatically, so do not also send it as a message.'

const STOP_WORDS = new Set(['a', 'an', 'and', 'the', 'of', 'for', 'in', 'on', 'to', 'with'])

// The first three words of the description, as guard-agent.sh names a teammate.
function nameFrom(call: Call): string {
  const words = (call.description || call.subagent_type || '').toLowerCase().match(/[a-z0-9]+/g) ?? []
  const slug = words.filter(word => !STOP_WORDS.has(word)).slice(0, 3).join('-').slice(0, 24).replace(/-+$/, '')
  return slug || 'agent'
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
    '--output-format',
    'json',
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

// The last element of what `claude -p --output-format json` prints is the
// result object. A run is a success when it exited 0 and its result is not an error.
function readRun(out: string, err: string, finish: ProcessSpawnResult | Error) {
  let last: { result?: unknown; is_error?: unknown } | undefined
  try {
    const parsed = JSON.parse(out)
    last = Array.isArray(parsed) ? parsed.at(-1) : parsed
  } catch {}
  const report = typeof last?.result === 'string' ? last.result : null
  const exit = finish instanceof Error ? `could not run: ${finish.message}` : finish.code === null ? `ended by ${finish.signal}` : `exit ${finish.code}`
  const isSuccess = !(finish instanceof Error) && finish.code === 0 && last?.is_error !== true && report !== null
  return { report, exit, isSuccess, printed: report ?? `${err}\n${out}`.trim().slice(-2000) }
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

// Runs the teammate's process on its brief and waits for it to end. Then the
// teammate ends: it leaves `team`, its worktree is destroyed, and what it
// reported is submitted. A teammate that was stopped meanwhile has left `team`
// already, and says nothing.
async function run($: EngineInterface, t: Teammate, call: Call, brief: string): Promise<void> {
  const conversation = conversationsEnded
  let out = ''
  let err = ''
  let finish: ProcessSpawnResult | Error
  try {
    const sessionId = crypto.randomUUID()
    await usageScript($, ['--teammate', await $.session.id(), sessionId, t.name])
    const argv = await argvOf($, call, sessionId)
    const cwd = t.worktree ?? (await $.session.cwd())
    if (t.isStopped) return
    const stream = $.process.spawn({ argv, input: brief, cwd })
    t.kill = () => stream.return({ code: null, signal: 'SIGTERM' })
    for (;;) {
      const piece = await stream.next()
      if (piece.done) {
        finish = piece.value
        break
      }
      if (piece.value.stream === 'stdout') out += piece.value.text
      else err += piece.value.text
    }
  } catch (error) {
    finish = error instanceof Error ? error : new Error(String(error))
  }
  if (team.get(t.name) !== t) return
  team.delete(t.name)
  const outcome = readRun(out, err, finish)
  // The worktree goes before the lead hears of the report, so the branch that
  // the report names has all the teammate's work by then.
  const kept = await removeWorktree($, t)
  if (conversation !== conversationsEnded) return
  const told = outcome.isSuccess
    ? `Teammate "${t.name}" finished.${kept} Its report, in full:\n\n${outcome.report}`
    : `Teammate "${t.name}" failed (${outcome.exit}).${kept}${outcome.printed ? ` What it printed:\n\n${outcome.printed}` : ''}`
  // A dropped prompt resolves, and a lead that has ended rejects.
  const sent = await $.prompt.submit({ text: told }).catch(() => ({ drop: 'the session ended' }))
  if (sent.drop !== undefined && conversation === conversationsEnded) unsent.push(told)
}

// Stops the teammate: it leaves `team`, its process ends, and its worktree is
// destroyed once the process is gone, because a process that still writes would
// leave the worktree dirty. The answer is removeWorktree's.
async function end($: EngineInterface, t: Teammate): Promise<string> {
  team.delete(t.name)
  t.isStopped = true
  await t.kill().catch(() => undefined)
  return removeWorktree($, t)
}

async function startTeammate($: EngineInterface, call: Call, signal: AbortSignal) {
  if (call.agentId) return { deny: NO_NESTING }
  if (call.subagent_type === 'fork') return { deny: NO_FORK }
  if (call.isolation && call.isolation !== 'worktree') return { deny: NO_ISOLATION }
  const t: Teammate = { name: uniqueName(nameFrom(call)), worktree: null, isStopped: false, kill: async () => {} }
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

  on('tool.call', { tool: 'SendMessage' }, ($, e, next) => {
    const t = typeof e.to === 'string' ? team.get(e.to) : undefined
    return dispatch === null || !t ? next(e) : { deny: NO_MESSAGE }
  })

  on('tool.call', { tool: 'TaskStop' }, ($, e, next) => {
    const t = team.get(e.task_id ?? e.shell_id ?? '')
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
