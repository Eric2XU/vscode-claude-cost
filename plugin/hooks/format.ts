import type { Tokens, Totals } from '../types'

export type TurnTokens = { input_tokens: number; output_tokens: number; cache_read_input_tokens: number; cache_creation_input_tokens: number; model: string }
export type Cost = { turn: number; session: number; day: number | null; month: number | null }

export function emptyTokens(): Tokens {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
}

export function emptyTotals(): Totals {
  return { tokens: emptyTokens(), turns: 0, lastUsd: 0, byModel: {} }
}

export function addTokens(a: Tokens, b: Tokens): Tokens {
  return { input: a.input + b.input, output: a.output + b.output, cacheRead: a.cacheRead + b.cacheRead, cacheWrite: a.cacheWrite + b.cacheWrite }
}

export function tokensOf(u: Omit<TurnTokens, 'model'>): Tokens {
  return { input: u.input_tokens, output: u.output_tokens, cacheRead: u.cache_read_input_tokens, cacheWrite: u.cache_creation_input_tokens }
}

// A main turn's usage plus the subagent tokens that ran inside it; the model stays the main turn's.
export function withPending(u: TurnTokens, p: Tokens | undefined): TurnTokens {
  if (!p) return u
  return {
    input_tokens: u.input_tokens + p.input,
    output_tokens: u.output_tokens + p.output,
    cache_read_input_tokens: u.cache_read_input_tokens + p.cacheRead,
    cache_creation_input_tokens: u.cache_creation_input_tokens + p.cacheWrite,
    model: u.model,
  }
}

// Returns a new Totals; the input (possibly frozen) is never mutated.
export function addUsage(t: Totals, u: TurnTokens): Totals {
  const add = tokensOf(u)
  return {
    ...t,
    tokens: addTokens(t.tokens, add),
    byModel: { ...t.byModel, [u.model]: addTokens(t.byModel[u.model] ?? emptyTokens(), add) },
  }
}

// Integer tenths avoid float errors at the rounding boundary (999_950 -> "1.00M", not "1000.0k").
export function fmtTokens(n: number): string {
  if (n < 1000) return String(n)
  if (n < 999_950) {
    const tenths = Math.round(n / 100)
    return `${Math.floor(tenths / 10)}.${tenths % 10}k`
  }
  return `${(n / 1e6).toFixed(2)}M`
}

export function fmtUsd(n: number): string {
  if (n === 0) return '$0.00'
  if (n < 0.01) return `$${n.toFixed(4)}`
  return `$${n.toFixed(2)}`
}

export function cachedPct(t: Tokens): number {
  const denom = t.input + t.cacheRead + t.cacheWrite
  return denom === 0 ? 0 : Math.round((100 * t.cacheRead) / denom)
}

export function totalTokens(t: Tokens): number {
  return t.input + t.output + t.cacheRead + t.cacheWrite
}

// Allocates a turn's USD cost across token types by price-ratio weights (read 0.1, write 1.25, input 1, output 5).
export function splitCost(turn: TurnTokens, turnUsd: number): { read: number; write: number; input: number; output: number } {
  const w = {
    read: 0.1 * turn.cache_read_input_tokens,
    write: 1.25 * turn.cache_creation_input_tokens,
    input: turn.input_tokens,
    output: 5 * turn.output_tokens,
  }
  const total = w.read + w.write + w.input + w.output
  if (total === 0) return { read: 0, write: 0, input: 0, output: 0 }
  return {
    read: (turnUsd * w.read) / total,
    write: (turnUsd * w.write) / total,
    input: (turnUsd * w.input) / total,
    output: (turnUsd * w.output) / total,
  }
}

export type FooterStyle = 'emoji' | 'plain'
// ctxPct: the context window's use after the turn; ms: the turn's wall-clock time. Shown in the emoji style only.
export type FooterExtra = { style?: FooterStyle; ctxPct?: number; ms?: number }

// Whole seconds, then minutes, then hours: 12s, 3m 05s, 1h 02m.
export function fmtDuration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m ${String(s % 60).padStart(2, '0')}s`
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`
}

// One line: the chat renders neither markdown nor line breaks reliably.
// Costs print as "0.0005$"; the session total is exact, per-category costs are estimated (splitCost).
// The emoji style marks each name/value pair with a single-code-point emoji (no variation selectors, which
// some Windows terminals draw at the wrong width); plain keeps the original wording.
export function formatFooter(turn: TurnTokens, _totals: Totals, cost: Cost | null, extra: FooterExtra = {}): string {
  const usd = (n: number) => `${fmtUsd(n).slice(1)}$`
  const sc = cost ? splitCost(turn, cost.turn) : null
  const part = (label: string, sep: string, tokens: number, part: number | null) =>
    `${label}${sep}${fmtTokens(tokens)}${part === null ? '' : `/${usd(part)}`}`
  // this turn's share of prompt input served from cache
  const hit = cachedPct({ input: turn.input_tokens, output: turn.output_tokens, cacheRead: turn.cache_read_input_tokens, cacheWrite: turn.cache_creation_input_tokens })
  const fresh = turn.input_tokens + turn.output_tokens

  if (extra.style === 'emoji') {
    const parts = [
      part('🆕 New ', '', fresh, sc && sc.input + sc.output),
      part('📖 Cache read ', '', turn.cache_read_input_tokens, sc && sc.read),
      part('📝 Cache write ', '', turn.cache_creation_input_tokens, sc && sc.write),
      `🎯 Hit ${hit}%`,
    ]
    if (cost) parts.unshift(`💰 Session ${usd(cost.session)} · 🔄 Turn ${usd(cost.turn)}`)
    if (extra.ctxPct !== undefined) parts.push(`🧠 Ctx ${extra.ctxPct}%`)
    if (extra.ms !== undefined) parts.push(`🕒 ${fmtDuration(extra.ms)}`)
    return parts.join(' | ')
  }

  const parts = [
    part('NewTokens', ': ', fresh, sc && sc.input + sc.output),
    part('CachedReadTokens', ': ', turn.cache_read_input_tokens, sc && sc.read),
    part('CachedWriteTokens', ': ', turn.cache_creation_input_tokens, sc && sc.write),
  ]
  if (cost) parts.unshift(`Session Cost: ${usd(cost.session)}`)
  parts.push(`Cache Hit Rate: ${hit}%`)
  return parts.join(' | ')
}

export function formatTable(totals: Totals, usd: number | null, day: number | null): string {
  const row = (name: string, t: Tokens) =>
    `| ${name} | ${fmtTokens(t.input)} | ${fmtTokens(t.cacheRead)} | ${fmtTokens(t.cacheWrite)} | ${fmtTokens(t.output)} |`
  const lines = ['| model | input | cache read | cache write | output |', '|---|---|---|---|---|']
  for (const [model, t] of Object.entries(totals.byModel)) lines.push(row(model, t))
  lines.push(row('**total**', totals.tokens))

  let session = `Session: ${totals.turns} turns · ${usd === null ? 'cost n/a' : fmtUsd(usd)} · cached ${cachedPct(totals.tokens)}%`
  if (day !== null) session += ` · today ${fmtUsd(day)}`
  return `${lines.join('\n')}\n\n${session}`
}
