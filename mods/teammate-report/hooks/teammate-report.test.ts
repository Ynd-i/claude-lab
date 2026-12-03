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

// Stands in for the engine beneath the mod. `published` is the report that
// team-report.sh keeps for the teammate, or undefined when it keeps none.
const engine = (on: On, published?: string) => {
  const seen = { queued: [] as string[], runs: 0 }
  on('session.id', () => ({ value: 'lead-session' }))
  on('process.run', () => {
    seen.runs += 1
    return {
      value: {
        exitCode: published === undefined ? 1 : 0,
        stdout: published ?? '',
        stderr: '',
        isStdoutTruncated: false,
        isStderrTruncated: false,
      },
    }
  })
  on('session.receive', (_, e) => {
    seen.queued.push(e.text)
    return { text: e.text }
  })
  return seen
}

test('a cut report reaches the lead as the published full report', async ($, on) => {
  const seen = engine(on, FULL)
  await $.session.receive(delivery(idle(CUT)))
  expect(seen.queued.length).toBe(1)
  expect(seen.queued[0]).toContain(FULL)
  expect(seen.queued[0]).toContain('api-tests')
  expect(seen.queued[0]).not.toContain('result truncated')
})

test('a notification that has the whole report passes unchanged', async ($, on) => {
  const seen = engine(on, FULL)
  await $.session.receive(delivery(idle(FULL)))
  expect(seen.queued).toEqual([idle(FULL)])
})

test('a notification with no published report passes unchanged', async ($, on) => {
  const seen = engine(on)
  await $.session.receive(delivery(idle(CUT)))
  expect(seen.queued).toEqual([idle(CUT)])
})

test('an empty published report does not replace the notification', async ($, on) => {
  const seen = engine(on, '')
  await $.session.receive(delivery(idle(CUT)))
  expect(seen.queued).toEqual([idle(CUT)])
})

test('any other message passes unchanged and the state folder is not read', async ($, on) => {
  const seen = engine(on, FULL)
  await $.session.receive(delivery('hello'))
  expect(seen.queued).toEqual(['hello'])
  expect(seen.runs).toBe(0)
})
