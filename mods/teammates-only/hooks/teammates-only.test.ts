import type { On } from 'claude-code'
import { expect, test } from 'claude-code/testing'

const spawn = {
  tool_use_id: 'toolu_1',
  prompt: 'count lines',
  description: 'Count lines',
  subagentType: 'general-purpose',
  provider: { plugin: 'engine', tier: 'core' },
  parentModel: 'claude-haiku-5-5',
  background: false,
  fork: false,
} as const

// Stands in for the engine beneath the mod: counts the agents it starts.
const engine = (on: On) => {
  const started = { count: 0 }
  on('agent.spawn', () => {
    started.count += 1
    return { model: 'claude-haiku-5-5', agentId: `agent-${started.count}` }
  })
  return started
}

test('a teammate starts', async ($, on) => {
  const started = engine(on)
  const result = await $.agent.spawn({ ...spawn, name: 'count-a', isTeammate: true, background: true })
  expect(result.deny).toBe(undefined)
  expect(started.count).toBe(1)
})

test('a subagent is refused with the reason', async ($, on) => {
  const started = engine(on)
  const result = await $.agent.spawn(spawn)
  expect(result.deny).toMatch(/5-minute prompt cache/)
  expect(started.count).toBe(0)
})

test("a workflow's agent and a command's fork are refused", async ($, on) => {
  const started = engine(on)
  const workflow = await $.agent.spawn({ ...spawn, workflow: { runId: 'wf_1', agentIndex: 1 } })
  const fork = await $.agent.spawn({ ...spawn, tool_use_id: '', subagentType: 'fork', fork: true })
  expect(workflow.deny).toMatch(/5-minute prompt cache/)
  expect(fork.deny).toMatch(/5-minute prompt cache/)
  expect(started.count).toBe(0)
})
