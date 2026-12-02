import type { On } from 'claude-code'
import { expect, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'

const PANE = {
  plugin: 'run-block',
  component: 'Pane',
  requestId: 'run-block',
  surface: 'desktop',
  props: {
    title: 'Run',
    isFocused: true,
    bodyColumns: 60,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 20 },
    view: {},
  },
} as const

const fence = (lang: string, body: string) => '```' + lang + '\n' + body + '\n```'

const reply = (text: string) => [
  { role: 'user' as const, text: 'do it', toolUses: [] },
  { role: 'assistant' as const, text, toolUses: [] },
]

// Stands in for the engine beneath the mod. Returns what the test can observe.
const engine = (
  on: On,
  text: string,
  ran: { exitCode: number; stdout: string; stderr: string } | Error = {
    exitCode: 0,
    stdout: '',
    stderr: '',
  },
) => {
  const seen = { opened: 0, runs: [] as string[][] }
  on('command.register', () => ({ value: { command: 'run-block' } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.messages', () => ({ value: reply(text) }))
  on('ui.open', () => {
    seen.opened += 1
    return { value: { isPlaced: true } }
  })
  on('process.run', (_, e) => {
    seen.runs.push([...e.argv])
    if (ran instanceof Error) return { deny: ran.message }
    return {
      value: { ...ran, isStdoutTruncated: false, isStderrTruncated: false },
    }
  })
  return seen
}

const start = async ($: Engine) => {
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  return $.command.run({
    command: 'run-block',
    args: '',
    origin: { kind: 'composer' },
    presentation: { isFullscreen: false, columns: 80 },
  })
}

test('/run-block lists both shell blocks of the newest reply', async ($, on) => {
  const seen = engine(on, `${fence('bash', 'ls -la\necho hi')}\ntext\n${fence('sh', 'pwd')}`)
  await start($)
  expect(seen.opened).toBe(1)

  const ui = await $.ui.mount(PANE)
  expect((await ui.find({ key: 'block-1' }))?.text).toMatch(/ls -la/)
  expect((await ui.find({ key: 'block-2' }))?.text).toMatch(/pwd/)
  expect((await ui.find({ key: 'block-1' }))?.props.hotkey).toBe('1')
  expect((await ui.find({ key: 'block-2' }))?.props.hotkey).toBe('2')
  await ui.unmount()
})

test('a reply with no shell block answers the person only and opens no pane', async ($, on) => {
  const seen = engine(on, `no code\n${fence('ts', 'const a = 1')}`)
  const answer = await start($)

  expect(answer.isTextDisplayOnly).toBe(true)
  expect(seen.opened).toBe(0)
})

test('a ts fence is ignored beside a shell fence', async ($, on) => {
  engine(on, `${fence('ts', 'const a = 1')}\n${fence('zsh', 'date')}`)
  await start($)

  const ui = await $.ui.mount(PANE)
  expect((await ui.find({ key: 'block-1' }))?.text).toMatch(/date/)
  expect(await ui.find({ key: 'block-2' })).toBeUndefined()
  await ui.unmount()
})

test('a block moves to confirm and runs nothing until y', async ($, on) => {
  const seen = engine(on, fence('bash', 'echo one\necho two'))
  await start($)

  const ui = await $.ui.mount(PANE)
  await ui.press({ key: 'block-1' })
  expect((await ui.find({ type: 'Text', text: /echo two/ }))?.text).toMatch(/echo one/)
  expect((await ui.find({ key: 'run' }))?.props.hotkey).toBe('y')
  expect((await ui.find({ key: 'back' }))?.props.hotkey).toBe('n')
  expect(seen.runs).toEqual([])
  await ui.unmount()
})

test('n goes back to the list', async ($, on) => {
  const seen = engine(on, fence('bash', 'echo one'))
  await start($)

  const ui = await $.ui.mount(PANE)
  await ui.press({ key: 'block-1' })
  await ui.press({ key: 'back' })
  expect(await ui.find({ key: 'block-1' })).toBeDefined()
  expect(seen.runs).toEqual([])
  await ui.unmount()
})

test('confirming runs the command and shows the exit code and output', async ($, on) => {
  const seen = engine(on, fence('bash', 'echo out'), {
    exitCode: 3,
    stdout: 'out\n',
    stderr: 'warn\n',
  })
  await start($)

  const ui = await $.ui.mount(PANE)
  await ui.press({ key: 'block-1' })
  await ui.press({ key: 'run' })

  expect(seen.runs).toEqual([['/bin/zsh', '-c', 'echo out']])
  expect(await ui.find({ type: 'Text', text: /Exit code 3/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /out\nwarn/ })).toBeDefined()
  await ui.press({ key: 'back' })
  expect(await ui.find({ key: 'block-1' })).toBeDefined()
  await ui.unmount()
})

test('a command that cannot finish shows the failure', async ($, on) => {
  engine(on, fence('bash', 'sleep 999'), new Error('timed out'))
  await start($)

  const ui = await $.ui.mount(PANE)
  await ui.press({ key: 'block-1' })
  await ui.press({ key: 'run' })
  expect(await ui.find({ type: 'Text', text: /Failed: .*timed out/ })).toBeDefined()
  await ui.unmount()
})
