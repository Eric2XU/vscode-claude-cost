export type Tokens = { input: number; output: number; cacheRead: number; cacheWrite: number }
// pending: subagent tokens since the last main-loop turn, folded into that turn's footer (their cost lands in it too)
export type Totals = { tokens: Tokens; turns: number; lastUsd: number; byModel: Record<string, Tokens>; pending?: Tokens }

// The event log's open chunk: lines not yet rolled into a finished chunk file, rewritten whole on each event.
// baselineUsd/sumTurnUsd reconcile the session at its end; lastEndAt measures idle time between main turns.
export type LogState = {
  sessionId: string | null
  seq: number
  lines: string[]
  failed: number
  dropped: number
  baselineUsd: number | null
  sumTurnUsd: number
  pendingTurns: number
  lastEndAt: number | null
}

declare module 'claude-code' {
  interface PluginState {
    'cost-meter': { totals: Totals; log: LogState }
  }
}
