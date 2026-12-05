import type { On, ProcessSpawnRequest } from 'claude-code'
import { type Engine, expect, type Plugin, test } from 'claude-code/testing'

const REPORT = `${'row 0001 of a long report\n'.repeat(200)}END-OF-REPORT`
const WORKTREES = '/repo/.claude/lab-worktrees/4242'
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const FEED = '/usr/bin/tail -n +1 -f "$0" | { "$@"; code=$?; /usr/bin/pkill -P $$ -x tail; exit "$code"; }'
// What `claude -p --output-format stream-json` prints, one line each: the
// replay of a message that entered, and the result of a turn that ended.
const replay = (text = 'the message') => `${JSON.stringify({ type: 'user', isReplay: true, message: { role: 'user', content: text } })}\n`
const result = (text: string, isError = false) => `${JSON.stringify({ type: 'result', is_error: isError, result: text })}\n`
// A teammate that takes its brief and answers it.
const answer = (text: string) => [`${JSON.stringify({ type: 'system' })}\n`, replay('the brief'), result(text)]
const later = () => new Promise<void>(resolve => setTimeout(resolve, 20))

// One process the engine starts for a teammate: what it prints, and how it
// ends. Without a `code` it stays alive until the mod ends it, or until the
// test makes the child print or exit (see `children`).
type Process = { stdout?: string[]; stderr?: string; code?: number; fail?: string }
// `above` is the pid of a headless lead above this session, as its environment
// names it; this session's own pid is 4242. `drops` is how many prompts the
// engine drops first, as it does while a Stop stands. `making` holds the
// worktree script's `create` until the test lets go, and `destroying` its
// `destroy`. `interrupting` holds the interrupter until the person interrupts.
// `inboxing` holds the making of an inbox, and `writing` each write to one;
// `writeFails` makes those writes fail.
type Options = {
  above?: string
  mode?: string
  processes?: Process[]
  worktreeFails?: boolean
  destroyFails?: boolean
  usageFails?: boolean
  drops?: number
  making?: Promise<void>
  destroying?: Promise<void>
  interrupting?: Promise<void>
  inboxing?: Promise<void>
  writing?: Promise<void>
  writeFails?: boolean
}

// Stands in for the engine beneath the mod, and records what the mod asked of it.
const engine = (on: On, options: Options = {}) => {
  const seen = {
    spawns: [] as ProcessSpawnRequest[],
    scripts: [] as string[][],
    stdins: [] as (string | undefined)[], // the standard input of each call in scripts
    killed: 0,
    inboxes: {} as Record<string, string[]>, // the lines written to each inbox that was made
    removed: [] as string[], // the inboxes that were removed
    children: [] as { print: (text: string) => void; exit: (code: number) => void }[], // one per process started
    passed: [] as string[],
    texts: [] as string[],
    waiting: [] as ((text: string) => void)[],
    contexts: [] as (readonly string[])[],
    cwd: '/repo',
    drops: options.drops ?? 0,
  }
  const processes = [...(options.processes ?? [])]
  const env: Record<string, string | undefined> = {
    HOME: '/home/me',
    USER: 'me',
    SHELL: '/bin/zsh',
    LANG: 'en_US.UTF-8',
    TMPDIR: '/tmp/me/',
    PATH: '/usr/bin:/bin',
    CLAUDE_LAB_LEAD: options.above,
  }
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.end', (_, e) => ({ sessionId: e.sessionId }))
  on('env.get', (_, e) => ({ value: env[e.name] }))
  on('env.set', (_, e) => {
    env[e.name] = e.value
    return { value: {} }
  })
  on('session.id', () => ({ value: 'lead-session' }))
  on('session.info', () => ({ value: { transcriptPath: '/home/me/.claude/projects/-repo/lead-session.jsonl' } }))
  on('session.cwd', () => ({ value: seen.cwd }))
  on('session.model', () => ({ value: 'claude-lead-model' }))
  on('process.hookEnv', () => ({ value: { CLAUDE_PID: '4242' } }))
  on('state.get', () => ({ value: { value: options.mode, version: 1 } }))
  on('fs.read', () => ({ value: 'DISPATCH' }))
  on('process.run', async (_, e) => {
    const [, ...script] = e.argv
    const finished = (exitCode: number, stdout = '', stderr = '') => ({ value: { exitCode, stdout, stderr, isStdoutTruncated: false, isStderrTruncated: false } })
    if (e.argv[0] === '/bin/ps') return finished(0, '/opt/claude\n')
    if (e.argv[0] === 'interrupt') {
      await options.interrupting
      return finished(0)
    }
    // The inbox: a shell makes it, a shell appends to it, and rm removes it.
    if (e.argv[0] === '/bin/sh' && e.argv[2]?.includes('mktemp')) {
      await options.inboxing
      const inbox = `/tmp/me/claude-lab-inbox.${Object.keys(seen.inboxes).length + 1}`
      seen.inboxes[inbox] = [e.init?.stdin ?? '']
      return finished(0, inbox)
    }
    if (e.argv[0] === '/bin/sh') {
      await options.writing
      if (options.writeFails) return finished(1, '', 'disk full')
      seen.inboxes[e.argv[3] ?? '']?.push(e.init?.stdin ?? '')
      return finished(0)
    }
    if (e.argv[0] === '/bin/rm') {
      seen.removed.push(e.argv[2] ?? '')
      return finished(0)
    }
    seen.scripts.push(script.map((word, i) => (i === 0 ? word.replace(/^.*\//, '') : word)))
    seen.stdins.push(e.init?.stdin)
    if (script[0]?.endsWith('/usage.sh') && options.usageFails) return { deny: 'no bash' }
    if (script[1] === 'create') await options.making
    if (script[1] === 'destroy') await options.destroying
    const isCreate = script[1] === 'create'
    const fails = (isCreate && options.worktreeFails) || (script[1] === 'destroy' && options.destroyFails)
    return {
      value: {
        exitCode: fails ? 1 : 0,
        stdout: isCreate ? `${WORKTREES}/${script[3]}.x1\n` : '',
        stderr: fails ? (isCreate ? 'not a git repository' : 'the worktree has changes') : '',
        isStdoutTruncated: false,
        isStderrTruncated: false,
      },
    }
  })
  on('process.spawn', async function* (_, e, next) {
    seen.spawns.push(e)
    const run = processes.shift() ?? { stdout: answer('ok') }
    if (run.fail) return { deny: run.fail }
    // What the process does, in order: a piece it prints, or its exit.
    const todo: ({ text: string } | { code: number })[] = []
    let wake = () => {}
    let isKilled = false
    // The engine kills the child when the mod leaves the stream: next.signal aborts.
    next.signal.addEventListener('abort', () => {
      isKilled = true
      seen.killed += 1
      wake()
    })
    seen.children.push({
      print: text => {
        todo.push({ text })
        wake()
      },
      exit: code => {
        todo.push({ code })
        wake()
      },
    })
    const child = seen.children.at(-1)
    for (const text of run.stdout ?? []) child?.print(text)
    if (run.code !== undefined) child?.exit(run.code)
    if (run.stderr) yield { stream: 'stderr', text: run.stderr }
    for (;;) {
      while (todo.length === 0 && !isKilled) await new Promise<void>(resolve => (wake = resolve))
      if (isKilled) {
        return { value: { code: null, signal: 'SIGTERM' } }
      }
      const step = todo.shift()
      if (step && 'code' in step) return { value: { code: step.code, signal: null } }
      if (step) yield { stream: 'stdout', text: step.text }
    }
  })
  on('prompt.submit', (_, e) => {
    if (seen.drops > 0) {
      seen.drops -= 1
      return { drop: 'a Stop stands' }
    }
    seen.contexts.push(e.context ?? [])
    const waiter = seen.waiting.shift()
    if (waiter) waiter(e.text)
    else seen.texts.push(e.text)
    return { text: e.text }
  })
  on('prompt.compose', () => ({ sections: [{ id: 'intro', text: 'ENGINE', scope: 'shared' }] }))
  on('tool.call', (_, e) => {
    seen.passed.push(e.tool)
    return { result: 'engine' }
  })
  // The next text the mod submits to the lead as a new turn.
  const submitted = () =>
    new Promise<string>(resolve => {
      const text = seen.texts.shift()
      if (text === undefined) seen.waiting.push(resolve)
      else resolve(text)
    })
  // A call answers before its process exists: this waits until `count` have started.
  const spawned = async (count = 1) => {
    while (seen.spawns.length < count) await new Promise(resolve => setTimeout(resolve, 1))
  }
  return { seen, submitted, spawned, env }
}

// The user messages in an inbox, as the process reads them: its first line is the brief.
const inboxOf = (seen: { inboxes: Record<string, string[]> }, at = 0) =>
  (Object.values(seen.inboxes)[at] ?? []).map(line => JSON.parse(line) as { type: string; message: { role: string; content: string } })

const start = ($: Engine, isInteractive = false) =>
  $.session.start({ cwd: '/repo', surface: null, isInteractive })

const dispatchCall = { tool: 'Agent', description: 'Count lines', prompt: 'count lines in README.md' } as const

test('a call starts one process with the right arguments and answers at once', async ($, on) => {
  const { seen, submitted, spawned } = engine(on, { mode: 'acceptEdits', processes: [{ stdout: [] }] })
  await start($)
  const launched = await $.tool.call({ ...dispatchCall, model: 'haiku', effort: 'low', subagent_type: 'Explore' })
  expect(launched.result).toMatchObject({ status: 'async_launched', agentId: 'count-lines', canContinueAgent: false })
  await spawned()
  expect(seen.spawns).toHaveLength(1)
  const [request] = seen.spawns
  // A shell feeds the inbox to the process, which is the shell's other arguments.
  const [inbox] = Object.keys(seen.inboxes)
  expect(request?.argv.slice(0, 4)).toEqual(['/bin/sh', '-c', FEED, inbox])
  // The lab's own folder is wherever the repository is checked out.
  expect(request?.argv.slice(4).map(word => word.replace(/^.*(?=\/mods\/teammates-only$)/, '').replace(UUID, '<session id>'))).toEqual([
    '/usr/bin/env',
    '-i',
    'HOME=/home/me',
    'USER=me',
    'LOGNAME=me',
    'SHELL=/bin/zsh',
    'LANG=en_US.UTF-8',
    'TMPDIR=/tmp/me/',
    'PATH=/usr/bin:/bin',
    'ANTHROPIC_MODEL=claude-lead-model',
    'CLAUDE_LAB_LEAD=4242',
    '/opt/claude',
    '-p',
    '--input-format',
    'stream-json',
    '--output-format',
    'stream-json',
    '--verbose',
    '--replay-user-messages',
    '--session-id',
    '<session id>',
    '--model',
    'haiku',
    '--effort',
    'low',
    '--agent',
    'Explore',
    '--permission-mode',
    'acceptEdits',
    '--plugin-dir',
    '/mods/teammates-only',
    '--disallowedTools',
    'Workflow',
    'Agent',
  ])
  // The process reads its brief from the inbox, and not from `input`.
  expect(request?.input).toBeUndefined()
  expect(inboxOf(seen)).toEqual([
    { type: 'user', message: { role: 'user', content: expect.stringMatching(/^count lines in README\.md\n\nEnd with your result as your final answer\./) } },
  ])
  expect(request?.cwd).toBe('/repo')
  seen.children[0]?.print(replay())
  seen.children[0]?.print(result('ok'))
  await submitted()
})

test('a settings PreToolUse hook that denies the call starts no teammate', async ($, on) => {
  const { seen } = engine(on)
  on('classic.PreToolUse', () => ({ deny: 'no agent may run on Fable' }))
  await start($)
  const answer = await $.tool.call({ ...dispatchCall, model: 'fable' })
  expect(answer).toMatchObject({ isError: true, text: expect.stringContaining('no agent may run on Fable') })
  await new Promise(resolve => setTimeout(resolve, 20))
  expect(seen.spawns).toHaveLength(0)
})

test('a teammate is noted for the usage report before its process starts, with the id its process gets', async ($, on) => {
  const { seen, submitted, spawned } = engine(on)
  await start($)
  await $.tool.call(dispatchCall)
  await spawned()
  await submitted()
  const noted = seen.scripts.filter(script => script[1] === '--teammate')
  expect(noted).toHaveLength(1)
  const argv = seen.spawns[0]?.argv ?? []
  const id = argv[argv.indexOf('--session-id') + 1]
  expect(id).toMatch(UUID)
  expect(noted[0]).toEqual(['usage.sh', '--teammate', 'lead-session', id, 'count-lines'])
})

test('a teammate still starts and reports when the usage note cannot be written', async ($, on) => {
  const { seen, submitted } = engine(on, { usageFails: true })
  await start($)
  await $.tool.call(dispatchCall)
  expect(await submitted()).toMatch(/^Teammate "count-lines" finished\./)
  expect(seen.spawns).toHaveLength(1)
})

test('the end of a session saves a usage record of the conversation that ends', async ($, on) => {
  const { seen } = engine(on)
  await start($)
  await $.session.end({ reason: 'clear', sessionId: 'lead', resume: { id: 'lead' } })
  const at = seen.scripts.findIndex(script => script[0] === 'usage.sh' && script[1] === '--hook')
  expect(at).toBeGreaterThanOrEqual(0)
  expect(JSON.parse(seen.stdins[at] ?? '')).toEqual({ hook_event_name: 'SessionEnd', transcript_path: '/home/me/.claude/projects/-repo/lead.jsonl' })
})

test('the teammate never runs looser than the lead, and runs as default when the mode is unknown', async ($, on) => {
  const { seen, submitted } = engine(on)
  await start($)
  await $.tool.call(dispatchCall)
  await submitted()
  expect(seen.spawns[0]?.argv).toContain('default')
  expect(seen.spawns[0]?.argv).not.toContain('--model')
  expect(seen.spawns[0]?.argv).not.toContain('--agent')
})

test('a second call with the same description gets its own name while the first works', async ($, on) => {
  const { seen, submitted, spawned } = engine(on, { processes: [{ stdout: [] }, { stdout: [] }] })
  await start($)
  const first = await $.tool.call(dispatchCall)
  const second = await $.tool.call(dispatchCall)
  expect(first.result).toMatchObject({ agentId: 'count-lines' })
  expect(second.result).toMatchObject({ agentId: 'count-lines-2' })
  await spawned(2)
  for (const child of seen.children) for (const text of answer('ok')) child.print(text)
  await submitted()
  await submitted()
})

test('two worktree calls of one message with the same description each get a name and a report', async ($, on) => {
  const { seen, submitted } = engine(on)
  await start($)
  const call = { ...dispatchCall, isolation: 'worktree' } as const
  const [first, second] = await Promise.all([$.tool.call(call), $.tool.call(call)])
  const texts = [await submitted(), await submitted()]
  expect([first.result, second.result]).toMatchObject([{ agentId: 'count-lines' }, { agentId: 'count-lines-2' }])
  expect(texts.map(text => text.slice(0, 32)).sort()).toEqual([
    'Teammate "count-lines" finished.',
    'Teammate "count-lines-2" finishe',
  ])
  expect(seen.spawns.map(request => request.cwd).sort()).toEqual([`${WORKTREES}/count-lines-2.x1`, `${WORKTREES}/count-lines.x1`])
})

test('the report is submitted whole when the process ends', async ($, on) => {
  const { seen, submitted } = engine(on, { processes: [{ stdout: answer(REPORT) }] })
  await start($)
  await $.tool.call(dispatchCall)
  expect(await submitted()).toBe(`Teammate "count-lines" finished. Its report, in full:\n\n${REPORT}`)
  // The process stays alive after its answer, so the mod ends it.
  expect(seen.killed).toBe(1)
})

test('a report that the lead drops rides along with the next prompt that enters', async ($, on) => {
  const { seen, spawned } = engine(on, { drops: 1, processes: [{ stdout: answer(REPORT) }] })
  await start($)
  await $.tool.call(dispatchCall)
  await spawned()
  await new Promise(resolve => setTimeout(resolve, 20))
  expect(seen.texts).toEqual([])
  await $.prompt.submit({ text: 'what did it find?', wait: true, origin: { kind: 'sdk' } })
  expect(seen.texts).toEqual(['what did it find?'])
  expect(seen.contexts).toEqual([[`Teammate "count-lines" finished. Its report, in full:\n\n${REPORT}`]])
  await $.prompt.submit({ text: 'and now?', wait: true, origin: { kind: 'sdk' } })
  expect(seen.contexts[1]).toEqual([])
})

test('a waiting report is not spent on a slash command, and does not outlive the conversation', async ($, on) => {
  const { seen, spawned } = engine(on, { drops: 1, processes: [{ stdout: answer('first') }, { stdout: answer('second') }] })
  await start($)
  await $.tool.call(dispatchCall)
  await spawned()
  await new Promise(resolve => setTimeout(resolve, 20))
  await $.prompt.submit({ text: '/context', wait: true, origin: { kind: 'sdk' }, command: { name: 'context' } as never })
  expect(seen.contexts).toEqual([[]])
  await $.prompt.submit({ text: 'what did it find?', wait: true, origin: { kind: 'sdk' } })
  expect(seen.contexts[1]).toEqual(['Teammate "count-lines" finished. Its report, in full:\n\nfirst'])

  seen.drops = 1
  await $.tool.call({ ...dispatchCall, description: 'other piece' })
  await spawned(2)
  await new Promise(resolve => setTimeout(resolve, 20))
  await $.session.end({ reason: 'clear', sessionId: 'lead', resume: { id: 'lead' } })
  await start($)
  await $.prompt.submit({ text: 'a new conversation', wait: true, origin: { kind: 'sdk' } })
  expect(seen.contexts[2]).toEqual([])
})

test('a failed run is reported as failed, with what it printed', async ($, on) => {
  const { submitted } = engine(on, {
    processes: [
      { stderr: 'no such model', code: 1 },
      { stdout: [replay(), result('API error: overloaded', true)] },
      { stdout: ['not json at all'], code: 0 },
      { fail: 'no such file' },
    ],
  })
  await start($)
  for (const description of ['one', 'two', 'three', 'four']) await $.tool.call({ ...dispatchCall, description })
  const texts = [await submitted(), await submitted(), await submitted(), await submitted()]
  const of = (name: string) => texts.find(text => text.startsWith(`Teammate "${name}"`))
  expect(of('one')).toBe('Teammate "one" failed (exit 1). What it printed:\n\nno such model')
  expect(of('two')).toBe('Teammate "two" failed (its turn ended in an error). What it printed:\n\nAPI error: overloaded')
  expect(of('three')).toBe('Teammate "three" failed (exit 0). What it printed:\n\nnot json at all')
  expect(of('four')).toMatch(/^Teammate "four" failed \(could not run: .*no such file\)\.$/)
})

test('a worktree call makes a worktree, runs in it, and destroys it before the report arrives', async ($, on) => {
  let destroyed = () => {}
  const { seen, submitted, spawned } = engine(on, {
    processes: [{ stdout: answer('on branch lab/count-lines.x1') }],
    destroying: new Promise<void>(resolve => (destroyed = resolve)),
  })
  await start($)
  await $.tool.call({ ...dispatchCall, isolation: 'worktree' })
  await spawned()
  expect(seen.scripts).toContainEqual(['team-worktree.sh', 'create', '/repo', 'count-lines'])
  const [request] = seen.spawns
  expect(request?.cwd).toBe(`${WORKTREES}/count-lines.x1`)
  expect(inboxOf(seen)[0]?.message.content).toContain(`Work only in the git worktree at ${WORKTREES}/count-lines.x1.`)
  expect(inboxOf(seen)[0]?.message.content).toContain('lab/count-lines.x1')
  // The report waits until the worktree is gone: its branch then has all the work.
  await new Promise(resolve => setTimeout(resolve, 20))
  expect(seen.scripts).toContainEqual(['team-worktree.sh', 'destroy', `${WORKTREES}/count-lines.x1`])
  expect(seen.texts).toEqual([])
  destroyed()
  expect(await submitted()).toBe('Teammate "count-lines" finished. Its report, in full:\n\non branch lab/count-lines.x1')
})

test('a report whose worktree cannot be destroyed says where the worktree stays', async ($, on) => {
  const { submitted } = engine(on, { destroyFails: true, processes: [{ stdout: answer('done') }] })
  await start($)
  await $.tool.call({ ...dispatchCall, isolation: 'worktree' })
  expect(await submitted()).toBe(
    `Teammate "count-lines" finished. Its worktree could not be destroyed and stays at ${WORKTREES}/count-lines.x1: the worktree has changes Its report, in full:\n\ndone`,
  )
})

test('a stop destroys the worktree of a working teammate', async ($, on) => {
  const { seen, spawned } = engine(on, { processes: [{ stdout: [] }] })
  await start($)
  await $.tool.call({ ...dispatchCall, isolation: 'worktree' })
  await spawned()
  expect(seen.scripts.filter(script => script[1] === 'destroy')).toEqual([])
  await $.tool.call({ tool: 'TaskStop', task_id: 'count-lines' })
  expect(seen.killed).toBe(1)
  expect(seen.scripts).toContainEqual(['team-worktree.sh', 'destroy', `${WORKTREES}/count-lines.x1`])
})

test('a stop whose worktree cannot be destroyed still stops, and says where the worktree stays', async ($, on) => {
  const { spawned } = engine(on, { destroyFails: true, processes: [{ stdout: [] }] })
  await start($)
  await $.tool.call({ ...dispatchCall, isolation: 'worktree' })
  await spawned()
  const stopped = await $.tool.call({ tool: 'TaskStop', task_id: 'count-lines' })
  expect(stopped.result).toMatchObject({
    task_id: 'count-lines',
    message: `Stopped teammate "count-lines". Its worktree could not be destroyed and stays at ${WORKTREES}/count-lines.x1: the worktree has changes`,
  })
})

test('a session that ends while a worktree is made starts no process and destroys the worktree', async ($, on) => {
  let made = () => {}
  const { seen } = engine(on, { making: new Promise<void>(resolve => (made = resolve)) })
  await start($)
  const call = $.tool.call({ ...dispatchCall, isolation: 'worktree' })
  await new Promise(resolve => setTimeout(resolve, 20))
  await $.session.end({ reason: 'other', sessionId: 'lead', resume: { id: 'lead' } })
  made()
  expect(await call).toMatchObject({ isError: true, text: expect.stringMatching(/session ended/) })
  await new Promise(resolve => setTimeout(resolve, 20))
  expect(seen.spawns).toEqual([])
  expect(seen.scripts).toContainEqual(['team-worktree.sh', 'destroy', `${WORKTREES}/count-lines.x1`])
})

// Stands above the mod, as the engine does for a person who interrupts the
// turn: once the test's `interrupting` lets go it settles the call itself, so
// the dispatch beneath is abandoned and the mod's `next.signal` aborts.
const interrupter = {
  name: 'interrupter',
  tier: 'prepend',
  register(on) {
    on('tool.run', { tool: 'Agent' }, ($, e, next) =>
      Promise.race([next(e), $.process.run(['interrupt']).then(() => ({ deny: 'interrupted' }))]),
    )
  },
} satisfies Plugin

test('a call interrupted while its worktree is made starts no process and destroys the worktree', { plugins: [interrupter] }, async ($, on) => {
  let made = () => {}
  let interrupt = () => {}
  const { seen } = engine(on, {
    making: new Promise<void>(resolve => (made = resolve)),
    interrupting: new Promise<void>(resolve => (interrupt = resolve)),
  })
  await start($)
  const call = $.tool.call({ ...dispatchCall, isolation: 'worktree' })
  await new Promise(resolve => setTimeout(resolve, 20))
  interrupt()
  await new Promise(resolve => setTimeout(resolve, 20))
  made()
  expect(await call).toMatchObject({ isError: true, text: expect.stringMatching(/interrupted/) })
  await new Promise(resolve => setTimeout(resolve, 20))
  expect(seen.spawns).toEqual([])
  expect(seen.scripts).toContainEqual(['team-worktree.sh', 'destroy', `${WORKTREES}/count-lines.x1`])
})

test('the worktree of a working teammate is destroyed when the session ends', async ($, on) => {
  const { seen, spawned } = engine(on, { processes: [{ stdout: [] }] })
  await start($)
  await $.tool.call({ ...dispatchCall, isolation: 'worktree' })
  await spawned()
  await $.session.end({ reason: 'other', sessionId: 'lead', resume: { id: 'lead' } })
  expect(seen.killed).toBe(1)
  expect(seen.scripts).toContainEqual(['team-worktree.sh', 'destroy', `${WORKTREES}/count-lines.x1`])
})

test('a teammate whose conversation ended while its worktree was destroyed tells the next one nothing', async ($, on) => {
  let destroyed = () => {}
  const { seen, spawned } = engine(on, { destroying: new Promise<void>(resolve => (destroyed = resolve)) })
  await start($)
  await $.tool.call({ ...dispatchCall, isolation: 'worktree' })
  await spawned()
  await new Promise(resolve => setTimeout(resolve, 20))
  await $.session.end({ reason: 'clear', sessionId: 'lead', resume: { id: 'lead' } })
  await start($)
  destroyed()
  await new Promise(resolve => setTimeout(resolve, 20))
  await $.prompt.submit({ text: 'a new conversation', wait: true, origin: { kind: 'sdk' } })
  expect(seen.texts).toEqual(['a new conversation'])
  expect(seen.contexts).toEqual([[]])
})

test('a teammate ends when it reports: a message to it passes on, and no later teammate gets its name', async ($, on) => {
  const { seen, submitted } = engine(on)
  await start($)
  const first = await $.tool.call(dispatchCall)
  await submitted()
  const sent = await $.tool.call({ tool: 'SendMessage', to: 'count-lines', message: 'and the tests?' })
  expect(sent.result).toBe('engine')
  expect(seen.passed).toEqual(['SendMessage'])
  expect(seen.spawns).toHaveLength(1)
  const second = await $.tool.call(dispatchCall)
  await submitted()
  expect([first.result, second.result]).toMatchObject([{ agentId: 'count-lines' }, { agentId: 'count-lines-2' }])
})

const message = (text: string) => ({ tool: 'SendMessage', to: 'count-lines', message: text }) as const

test('a message to a working teammate is written to its inbox, and starts no second process', async ($, on) => {
  const { seen, submitted, spawned } = engine(on, { processes: [{ stdout: [] }] })
  await start($)
  await $.tool.call(dispatchCall)
  await spawned()
  const sent = await $.tool.call(message('use the other file'))
  expect(sent.result).toMatchObject({ success: true, message: expect.stringContaining('Sent to "count-lines".') })
  expect(inboxOf(seen).slice(1)).toEqual([
    { type: 'user', message: { role: 'user', content: 'A message from your caller arrived while you work:\n\nuse the other file' } },
  ])
  expect(seen.passed).toEqual([])
  expect(seen.spawns).toHaveLength(1)
  // The process takes both lines and answers.
  const [child] = seen.children
  for (const text of [replay('the brief'), replay('the message'), result('used the other file')]) child?.print(text)
  expect(await submitted()).toBe('Teammate "count-lines" finished. Its report, in full:\n\nused the other file')
})

test('a message and a stop that give the description for the name reach the teammate', async ($, on) => {
  const { seen, spawned } = engine(on, { processes: [{ stdout: [] }] })
  await start($)
  await $.tool.call({ ...dispatchCall, description: 'Count the lines' })
  await spawned()
  const sent = await $.tool.call({ tool: 'SendMessage', to: 'Count the lines', message: 'use the other file' })
  expect(sent.result).toMatchObject({ success: true, message: expect.stringContaining('Sent to "count-lines".') })
  expect(inboxOf(seen)).toHaveLength(2)
  const stopped = await $.tool.call({ tool: 'TaskStop', task_id: 'Count the lines' })
  expect(stopped.result).toMatchObject({ task_id: 'count-lines' })
  expect(seen.killed).toBe(1)
  expect(seen.passed).toEqual([])
})

test('a message that enters during a tool call is answered in the turn that follows the brief', async ($, on) => {
  const { seen, submitted, spawned } = engine(on, { processes: [{ stdout: [replay('the brief')] }] })
  await start($)
  await $.tool.call(dispatchCall)
  await spawned()
  await $.tool.call(message('use the other file'))
  const [child] = seen.children
  child?.print(replay('the message'))
  await later()
  expect(seen.texts).toEqual([])
  child?.print(result('the answer to both'))
  expect(await submitted()).toBe('Teammate "count-lines" finished. Its report, in full:\n\nthe answer to both')
  expect(seen.killed).toBe(1)
})

test('a message that waits for the end of a turn gets a second turn, and the report holds both answers', async ($, on) => {
  const { seen, submitted, spawned } = engine(on, { processes: [{ stdout: [replay('the brief')] }] })
  await start($)
  await $.tool.call(dispatchCall)
  await spawned()
  await $.tool.call(message('and the tests?'))
  const [child] = seen.children
  // The first turn ends before the message enters: this is no report yet.
  child?.print(result('README.md has 12 lines'))
  await later()
  expect(seen.texts).toEqual([])
  expect(seen.killed).toBe(0)
  child?.print(replay('the message'))
  child?.print(result('there are no tests'))
  expect(await submitted()).toBe('Teammate "count-lines" finished. Its report, in full:\n\nREADME.md has 12 lines\n\nthere are no tests')
  expect(seen.killed).toBe(1)
})

test('a message whose write fails is refused with the reason', async ($, on) => {
  const { seen, submitted, spawned } = engine(on, { writeFails: true, processes: [{ stdout: [replay('the brief')] }] })
  await start($)
  await $.tool.call(dispatchCall)
  await spawned()
  const sent = await $.tool.call(message('and the tests?'))
  expect(sent).toMatchObject({ isError: true, text: 'Blocked: the message could not be written for "count-lines": disk full' })
  // The teammate still works, and the refused message is not waited for.
  seen.children[0]?.print(result('README.md has 12 lines'))
  expect(await submitted()).toBe('Teammate "count-lines" finished. Its report, in full:\n\nREADME.md has 12 lines')
})

test('a teammate that answered while a write failed reports once the write has failed', async ($, on) => {
  let write = () => {}
  const { seen, submitted, spawned } = engine(on, {
    writeFails: true,
    writing: new Promise<void>(resolve => (write = resolve)),
    processes: [{ stdout: [replay('the brief')] }],
  })
  await start($)
  await $.tool.call(dispatchCall)
  await spawned()
  const sent = $.tool.call(message('and the tests?'))
  await later()
  // The result arrives while the write is in flight: the message is not lost by a report.
  seen.children[0]?.print(result('README.md has 12 lines'))
  await later()
  expect(seen.texts).toEqual([])
  expect(seen.killed).toBe(0)
  write()
  expect(await sent).toMatchObject({ isError: true, text: expect.stringContaining('disk full') })
  expect(await submitted()).toBe('Teammate "count-lines" finished. Its report, in full:\n\nREADME.md has 12 lines')
  expect(seen.killed).toBe(1)
})

test('a message that is no plain text, or that comes before the inbox exists, is refused', async ($, on) => {
  let made = () => {}
  const { seen, spawned } = engine(on, { inboxing: new Promise<void>(resolve => (made = resolve)), processes: [{ stdout: [] }] })
  await start($)
  await $.tool.call(dispatchCall)
  await later()
  const early = await $.tool.call(message('hello'))
  expect(early).toMatchObject({ isError: true, text: 'Blocked: this teammate is still starting. Send the message again.' })
  made()
  await spawned()
  const object = await $.tool.call({ tool: 'SendMessage', to: 'count-lines', message: { type: 'shutdown_request' } } as never)
  expect(object).toMatchObject({ isError: true, text: expect.stringContaining('reads plain text only') })
  expect(inboxOf(seen)).toHaveLength(1)
  expect(seen.passed).toEqual([])
})

test('a JSON line that arrives in two pieces is read as one line', async ($, on) => {
  const { seen, submitted, spawned } = engine(on, { processes: [{ stdout: [] }] })
  await start($)
  await $.tool.call(dispatchCall)
  await spawned()
  const lines = `${replay('the brief')}${result('whole')}`
  const [child] = seen.children
  child?.print(lines.slice(0, 40))
  child?.print(lines.slice(40, lines.length - 15))
  child?.print(lines.slice(lines.length - 15))
  expect(await submitted()).toBe('Teammate "count-lines" finished. Its report, in full:\n\nwhole')
})

test('a message to any other name passes on', async ($, on) => {
  const { seen } = engine(on)
  await start($)
  await $.tool.call({ tool: 'SendMessage', to: 'main', message: 'hi' })
  expect(seen.passed).toEqual(['SendMessage'])
})

test('TaskStop ends the process and the teammate says nothing more', async ($, on) => {
  const { seen, spawned } = engine(on, { processes: [{ stdout: [] }] })
  await start($)
  await $.tool.call(dispatchCall)
  await spawned()
  const stopped = await $.tool.call({ tool: 'TaskStop', task_id: 'count-lines' })
  expect(stopped.result).toMatchObject({ task_id: 'count-lines' })
  expect(seen.killed).toBe(1)
  // A stopped teammate reports nothing, not even that it was stopped.
  await new Promise(resolve => setTimeout(resolve, 20))
  expect(seen.texts).toEqual([])
  const sent = await $.tool.call({ tool: 'SendMessage', to: 'count-lines', message: 'hi' })
  expect(seen.passed).toEqual(['SendMessage'])
  expect(sent.result).toBe('engine')
})

test('a teammate that is stopped before its process exists starts none', async ($, on) => {
  const { seen } = engine(on)
  await start($)
  await $.tool.call(dispatchCall)
  await $.tool.call({ tool: 'TaskStop', task_id: 'count-lines' })
  await new Promise(resolve => setTimeout(resolve, 20))
  expect(seen.spawns).toEqual([])
  expect(seen.texts).toEqual([])
  expect(seen.removed).toEqual(Object.keys(seen.inboxes))
})

test('an inbox is removed when its teammate reports, fails, and is stopped', async ($, on) => {
  const { seen, submitted, spawned } = engine(on, { processes: [{ stdout: answer('ok') }, { code: 1 }, { stdout: [] }] })
  await start($)
  for (const description of ['one', 'two', 'three']) await $.tool.call({ ...dispatchCall, description })
  await spawned(3)
  await submitted()
  await submitted()
  await $.tool.call({ tool: 'TaskStop', task_id: 'three' })
  expect(Object.keys(seen.inboxes)).toHaveLength(3)
  expect(seen.removed.sort()).toEqual(Object.keys(seen.inboxes))
})

test('TaskStop with any other id passes on', async ($, on) => {
  const { seen } = engine(on)
  await start($)
  await $.tool.call({ tool: 'TaskStop', task_id: 'bash-1' })
  expect(seen.passed).toEqual(['TaskStop'])
})

test('the session end stops every process', async ($, on) => {
  const { seen, spawned } = engine(on, { processes: [{ stdout: [] }, { stdout: [] }] })
  await start($)
  await $.tool.call({ ...dispatchCall, description: 'one' })
  await $.tool.call({ ...dispatchCall, description: 'two' })
  await spawned(2)
  await $.session.end({ reason: 'other', sessionId: 'lead', resume: { id: 'lead' } })
  expect(seen.killed).toBe(2)
})

test('Workflow and an Agent call from inside an agent are refused', async ($, on) => {
  const { seen } = engine(on)
  await start($)
  const workflow = await $.tool.call({ tool: 'Workflow', script: 'agent("x")' } as never)
  const nested = await $.tool.call({ ...dispatchCall, agentId: 'agent-1' })
  expect(workflow.deny).toMatch(/5-minute prompt cache/)
  expect(nested).toMatchObject({ isError: true, text: expect.stringMatching(/5-minute prompt cache/) })
  expect(seen.spawns).toHaveLength(0)
  expect(seen.passed).toEqual([])
})

test('a fork is refused', async ($, on) => {
  const { seen } = engine(on)
  await start($)
  const fork = await $.tool.call({ ...dispatchCall, subagent_type: 'fork' })
  expect(fork).toMatchObject({ isError: true, text: expect.stringMatching(/a fork would run on the 5-minute prompt cache/) })
  expect(seen.spawns).toEqual([])
})

test('the lead names itself in the environment of what it starts', async ($, on) => {
  const first = engine(on)
  await start($)
  expect(first.env.CLAUDE_LAB_LEAD).toBe('4242')
})

test('a session that finds its own pid as the lead still acts, as after a reload of the mod', async ($, on) => {
  const { submitted } = engine(on, { above: '4242' })
  await start($)
  const answer = await $.tool.call(dispatchCall)
  expect(answer.result).toMatchObject({ status: 'async_launched' })
  await submitted()
})

test('an isolation other than a worktree is refused', async ($, on) => {
  const { seen } = engine(on)
  await start($)
  const remote = await $.tool.call({ ...dispatchCall, isolation: 'remote' })
  expect(remote).toMatchObject({ isError: true, text: expect.stringMatching(/isolation "worktree"/) })
  expect(seen.spawns).toHaveLength(0)
})

test('a call whose worktree cannot be made is refused with the reason and starts nothing', async ($, on) => {
  const { seen } = engine(on, { worktreeFails: true })
  await start($)
  const answer = await $.tool.call({ ...dispatchCall, isolation: 'worktree' })
  expect(answer).toMatchObject({ isError: true, text: 'Blocked: the teammate could not start: not a git repository' })
  expect(seen.spawns).toHaveLength(0)
})

test('the dispatch prompt joins the system prompt of a session without a terminal', async ($, on) => {
  engine(on)
  await start($)
  const composed = await $.prompt.compose({ model: 'm', promptModel: 'm', surfaces: [], tools: [], outputStyle: null, traits: ['print'] })
  expect(composed.sections.map(section => section.id)).toEqual(['intro', 'headless-teammates:dispatch'])
  expect(composed.sections[1]?.text).toBe('DISPATCH')
})

test('an interactive session passes every event on unchanged', async ($, on) => {
  const { seen } = engine(on)
  await start($, true)
  const agent = await $.tool.call(dispatchCall)
  const workflow = await $.tool.call({ tool: 'Workflow', script: 'agent("x")' } as never)
  const composed = await $.prompt.compose({ model: 'm', promptModel: 'm', surfaces: [], tools: [], outputStyle: null, traits: [] })
  expect([agent.result, workflow.result]).toEqual(['engine', 'engine'])
  expect(seen.passed).toEqual(['Agent', 'Workflow'])
  expect(seen.spawns).toHaveLength(0)
  expect(composed.sections.map(section => section.id)).toEqual(['intro'])
  await $.session.end({ reason: 'other', sessionId: 'lead', resume: { id: 'lead' } })
  expect(seen.scripts).toEqual([])
})

test("a session inside a teammate passes every event on unchanged", async ($, on) => {
  const { seen } = engine(on, { above: '999' })
  await start($)
  const agent = await $.tool.call(dispatchCall)
  const composed = await $.prompt.compose({ model: 'm', promptModel: 'm', surfaces: [], tools: [], outputStyle: null, traits: [] })
  expect(agent.result).toBe('engine')
  expect(seen.spawns).toHaveLength(0)
  expect(composed.sections.map(section => section.id)).toEqual(['intro'])
})
