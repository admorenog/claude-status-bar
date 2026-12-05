export type Meter = { label: string; percent: number; resetsAt?: string }
export type Usage = { meters: Meter[] }

declare module 'claude-code' {
  interface PluginState {
    'usage-status': { usage: Usage | null }
  }
}
