export type Block = { id: string; command: string }

export type Run =
  | { phase: 'idle' }
  | { phase: 'confirm'; blockId: string }
  | { phase: 'running'; blockId: string }
  | { phase: 'done'; blockId: string; exitCode: number; output: string }
  | { phase: 'failed'; blockId: string; error: string }

export type RunPane = { blocks: Block[]; run: Run }

declare module 'claude-code' {
  interface PluginState {
    'run-block': { pane: Shaped<RunPane> }
  }
}
