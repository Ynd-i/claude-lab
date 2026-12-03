import type { On } from 'claude-code'
import { expect, test } from 'claude-code/testing'

const CUT = 'row 0001\nrow 0\n[result truncated — ask the agent for the rest via SendMessage]'
const FULL = 'row 0001\nrow 0002\n"quoted" {braces}\nEND-OF-REPORT'

const idle = (result: string) =>
  JSON.stringify({
    type: 'idle_notification',
    from: 'api-tests',
    timestamp: '2026-12-03T09:50:47.277Z',
    idleReason: 'available',
    result,
  })

const delivery = (text: string) =>
  ({ origin: { kind: 'peer', teammate: 'api-tests', isVerified: false }, text }) as const

// Stands in for the engine beneath the mod. `state` is what the lab's state
// folder answers: 0 a live Agent call took the report, 4 the saved report is on
// standard output, 3 neither.
const engine = (on: On, state: { exitCode: number; stdout: string }) => {
  const seen = { queued: [] as string[], runs: 0 }
  on('session.id', () => ({ value: 'lead-session' }))
  on('process.run', () => {
    seen.runs += 1
    return { value: { ...state, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  on('session.receive', (_, e) => {
    seen.queued.push(e.text)
    return { text: e.text }
  })
  return seen
}

test('a report that the Agent call already returned is consumed', async ($, on) => {
  const seen = engine(on, { exitCode: 0, stdout: '' })
  const result = await $.session.receive(delivery(idle(CUT)))
  expect(result.consumed).toBeDefined()
  expect(seen.queued).toEqual([])
})

test('a cut report reaches the lead as the saved full report', async ($, on) => {
  const seen = engine(on, { exitCode: 4, stdout: FULL })
  await $.session.receive(delivery(idle(CUT)))
  expect(seen.queued.length).toBe(1)
  expect(JSON.parse(seen.queued[0] ?? '')).toEqual(JSON.parse(idle(FULL)))
})

test('the text around the notification is kept', async ($, on) => {
  const seen = engine(on, { exitCode: 4, stdout: FULL })
  await $.session.receive(delivery(`<teammate-message>\n${idle(CUT)}\n</teammate-message>\nnote`))
  expect(seen.queued).toEqual([`<teammate-message>\n${idle(FULL)}\n</teammate-message>\nnote`])
})

test('a notification with no saved report passes unchanged', async ($, on) => {
  const seen = engine(on, { exitCode: 3, stdout: '' })
  await $.session.receive(delivery(idle(CUT)))
  expect(seen.queued).toEqual([idle(CUT)])
})

test('any other message passes unchanged and the state folder is not read', async ($, on) => {
  const seen = engine(on, { exitCode: 4, stdout: FULL })
  await $.session.receive(delivery('hello'))
  expect(seen.queued).toEqual(['hello'])
  expect(seen.runs).toBe(0)
})
