export type Meter = { label: string; percent: number; resetsAt?: string }
export type Usage = { meters: Meter[] }
export type Triple = { added: number; modified: number; deleted: number }
export type DiffStats = { files: Triple; lines: Triple }

declare module 'claude-code' {
  interface PluginState {
    'usage-status': { usage: Usage | null; diff: DiffStats | null }
  }
}
