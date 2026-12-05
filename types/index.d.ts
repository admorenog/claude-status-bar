export type Meter = { label: string; percent: number; resetsAt?: string }
export type Usage = { meters: Meter[] }
export type Triple = { added: number; modified: number; deleted: number }
export type FileState = 'added' | 'modified' | 'deleted' | 'renamed'
export type FileDiff = { path: string; state: FileState; lines: Triple; patch?: string }
export type DiffStats = { files: Triple; lines: Triple; list: FileDiff[] }
export type ContextRow = { name: string; tokens: number; isDeferred: boolean }
export type ContextDetail = { model: string; total: number; max: number; rows: ContextRow[] }

declare module 'claude-code' {
  interface PluginState {
    'usage-status': {
      usage: Usage | null
      diff: Shaped<DiffStats | null>
      context: ContextDetail | null
      selected: string | null
    }
  }
}
