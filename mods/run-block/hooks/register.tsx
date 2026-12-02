import { atom, read, update } from 'claude-code'
import type { Register } from 'claude-code'

import type { Block, Run, RunPane } from '../types'

const PANE = 'run-block'
const MAX_BLOCKS = 9
const TIMEOUT_MS = 120_000
const FENCE = /^```(?:bash|sh|zsh|shell)[ \t]*\n([\s\S]*?)^```[ \t]*$/gm

const idle: RunPane = { blocks: [], run: { phase: 'idle' } }
const pane = atom({ plugin: 'run-block', key: 'pane' } as const, idle, {
  shape: 'run-pane-1',
})

const blocksOf = (text: string): Block[] =>
  [...text.matchAll(FENCE)]
    .map(match => (match[1] ?? '').trim())
    .filter(command => command !== '')
    .slice(0, MAX_BLOCKS)
    .map((command, i) => ({ id: String(i + 1), command }))

const firstLine = (command: string) => command.split('\n')[0] ?? ''

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: 'run-block',
      description: 'Run a shell block from the latest reply, after a confirm step',
    })

    return next(e)
  })

  on('command.run', { command: 'run-block' }, async $ => {
    const messages = await $.session.messages({ last: 20 })
    const found = Array.isArray(messages)
      ? messages
          .filter(m => m.role === 'assistant')
          .reverse()
          .map(m => blocksOf(m.text))
          .find(blocks => blocks.length > 0)
      : undefined
    if (!found) {
      return { text: 'No shell block in the latest reply.', isTextDisplayOnly: true }
    }

    await update($, pane, () => ({ blocks: found, run: { phase: 'idle' } }))
    await $.ui.open({ id: PANE, title: 'Run', focus: true, closeOnEscape: true })

    return {
      text: `${found.length} shell block${found.length === 1 ? '' : 's'} in the Run pane.`,
      isTextDisplayOnly: true,
    }
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text, Button } = $.ui.resolve(e)
    const { blocks, run } = await read($, pane)
    const go = (next: Run) => update($, pane, p => ({ ...p, run: next }))
    const back = <Button key="back" plain hotkey="b" onPress={() => go({ phase: 'idle' })}>Back</Button>

    const execute = async () => {
      const current = await read($, pane)
      if (current.run.phase !== 'confirm') return
      const blockId = current.run.blockId
      const block = current.blocks.find(b => b.id === blockId)
      if (!block) return
      await go({ phase: 'running', blockId })
      try {
        const ran = await $.process.run(['/bin/zsh', '-c', block.command], {
          timeoutMs: TIMEOUT_MS,
        })
        const output = (ran.stdout + ran.stderr).replace(/\n+$/, '')
        await go({ phase: 'done', blockId, exitCode: ran.exitCode, output })
      } catch (error) {
        await go({
          phase: 'failed',
          blockId,
          error: error instanceof Error ? error.message : String(error),
        })
      }
    }

    if (run.phase === 'idle') {
      return (
        <Box flexDirection="column">
          {blocks.map((b, i) => (
            <Button
              key={`block-${b.id}`}
              plain
              hotkey={String(i + 1)}
              onPress={() => go({ phase: 'confirm', blockId: b.id })}
            >
              {firstLine(b.command)}
            </Button>
          ))}
        </Box>
      )
    }

    const block = blocks.find(b => b.id === run.blockId)
    const command = <Text>{block?.command ?? ''}</Text>

    if (run.phase === 'confirm') {
      return (
        <Box flexDirection="column">
          {command}
          <Button key="run" plain hotkey="y" onPress={execute}>Run</Button>
          <Button key="back" plain hotkey="n" onPress={() => go({ phase: 'idle' })}>Back</Button>
        </Box>
      )
    }

    if (run.phase === 'running') {
      return (
        <Box flexDirection="column">
          {command}
          <Text dimColor>Running, 2 minute limit.</Text>
        </Box>
      )
    }

    if (run.phase === 'failed') {
      return (
        <Box flexDirection="column">
          {command}
          <Text>Failed: {run.error}</Text>
          {back}
        </Box>
      )
    }

    const room = Math.max(1, (e.viewport?.rows ?? 24) - 8)
    const tail = run.output.split('\n').slice(-room).join('\n')

    return (
      <Box flexDirection="column">
        {command}
        <Text>Exit code {run.exitCode}</Text>
        <Text>{tail}</Text>
        {back}
      </Box>
    )
  })
}
