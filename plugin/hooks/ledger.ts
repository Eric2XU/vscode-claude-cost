import type { LogState, Tokens } from '../types'

// The per-session event log: ~/.claude/cost-meter/logs/<sessionId>/<seq>.jsonl, one JSON event per line.
// $.fs has no append, so the open chunk's lines live in $.state and the chunk file is rewritten whole on each
// event; at CHUNK_LINES the chunk is closed and the next one starts. A failed write keeps the lines for the next.
// Lines hold counts, costs, ids, tool names and model only: never prompts, answers, tool arguments or paths read.

export const LOG_SCHEMA = 1
export const PLUGIN_VERSION = '1.0.0' // keep in step with .claude-plugin/plugin.json
export const CHUNK_LINES = 50
export const MAX_BUFFERED = 200 // bound on lines held while writes keep failing; older ones are dropped and counted

export type LogEvent = { ev: string } & Record<string, unknown>

export function emptyLog(sessionId: string | null = null): LogState {
  return { sessionId, seq: 1, lines: [], failed: 0, dropped: 0, baselineUsd: null, sumTurnUsd: 0, pendingTurns: 0, lastEndAt: null }
}

// The state to log under for this session: a /clear runs on under a new id with no session.start, so a held
// log of another id starts over rather than spill into the new session's folder.
export function logFor(held: LogState | undefined, sessionId: string): LogState {
  return held && held.sessionId === sessionId ? held : emptyLog(sessionId)
}

export function addLines(s: LogState, lines: string[]): LogState {
  let all = [...s.lines, ...lines]
  let dropped = s.dropped
  if (all.length > MAX_BUFFERED) {
    dropped += all.length - MAX_BUFFERED
    all = all.slice(-MAX_BUFFERED)
  }
  return { ...s, lines: all, dropped }
}

export const chunkName = (seq: number) => `${String(seq).padStart(4, '0')}.jsonl`
export const chunkText = (lines: string[]) => (lines.length ? `${lines.join('\n')}\n` : '')

// After the chunk was written: a full chunk is closed and the next starts empty.
export function afterWrite(s: LogState): LogState {
  return s.lines.length >= CHUNK_LINES ? { ...s, seq: s.seq + 1, lines: [] } : s
}

export function line(ev: LogEvent, nowMs: number): string {
  return JSON.stringify({ v: LOG_SCHEMA, t: new Date(nowMs).toISOString(), ...ev })
}

// Six decimals: enough for a fraction of a cent, short enough to read.
export const r6 = (n: number) => Math.round(n * 1e6) / 1e6

export function roundParts<T extends Record<string, number>>(p: T): T {
  return Object.fromEntries(Object.entries(p).map(([k, v]) => [k, r6(v)])) as T
}

export const isZero = (t: Tokens | undefined) => !t || t.input + t.output + t.cacheRead + t.cacheWrite === 0

// Retention. The plugin deletes only names it writes itself: NNNN.jsonl chunks inside logs/<sessionId>/.
// Anything else in the folder is left alone.
export const DAY_MS = 86_400_000
export const RETENTION_DEFAULT_DAYS = 30
export const MAX_REMOVALS = 500 // per run, so a first run over a long backlog never stalls a session start
export const CHUNK_FILE = /^\d{4}\.jsonl$/
export type DirEntry = { name: string; kind: string; mtimeMs: number }

// The retention option as days; 0 means keep everything.
export function retentionDays(option: unknown): number {
  if (option === 'keep') return 0
  const n = Number(option)
  return Number.isFinite(n) && n > 0 ? n : RETENTION_DEFAULT_DAYS
}

// The chunk files of one session's log folder to delete: all of them, but only once the newest file is older
// than the cutoff, so a session that is still being logged is never cut in half.
export function staleChunks(files: DirEntry[], cutoffMs: number): string[] {
  const chunks = files.filter(f => f.kind === 'file' && CHUNK_FILE.test(f.name))
  if (!chunks.length || Math.max(...chunks.map(f => f.mtimeMs)) >= cutoffMs) return []
  return chunks.map(f => f.name)
}

// Checks on one main turn's cost reading; each anomaly is logged as its own line.
export function turnAnomalies(usd: number | null, prevUsd: number): LogEvent[] {
  if (usd === null) return [{ ev: 'anomaly', kind: 'no_cost' }]
  if (usd < prevUsd - 1e-9) return [{ ev: 'anomaly', kind: 'negative_delta', before: r6(prevUsd), after: r6(usd) }]
  return []
}

// The session's books at its end.
// unreconciled: the turn costs logged don't add up to the ledger's growth since the baseline (a clamped
//   negative delta, a ledger reset, or lines lost).
// unabsorbed_spend: cost that grew after the last main turn, which no turn's footer showed (background model
//   calls, a last turn that ended with no usage).
// pending_at_end: subagent tokens no main turn took in.
export function endAnomalies(s: LogState, ledgerUsd: number, usd: number | null, pending: Tokens | undefined): LogEvent[] {
  const out: LogEvent[] = []
  if (s.baselineUsd !== null) {
    const gap = ledgerUsd - s.baselineUsd - s.sumTurnUsd
    if (Math.abs(gap) >= 0.0001) out.push({ ev: 'anomaly', kind: 'unreconciled', gapUsd: r6(gap) })
  }
  if (usd !== null && usd - ledgerUsd >= 0.0001) out.push({ ev: 'anomaly', kind: 'unabsorbed_spend', usd: r6(usd - ledgerUsd) })
  if (!isZero(pending)) out.push({ ev: 'anomaly', kind: 'pending_at_end', tokens: pending })
  return out
}
