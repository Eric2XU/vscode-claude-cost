import { test, expect } from 'claude-code/testing'
import {
  emptyTokens, emptyTotals, addUsage, fmtTokens, fmtUsd, cachedPct, totalTokens, formatFooter, formatTable, splitCost, fmtDuration,
} from './format'

const turn = { input_tokens: 5000, output_tokens: 1600, cache_read_input_tokens: 82600, cache_creation_input_tokens: 1300, model: 'claude-x' }
// Footer example: total 37,833 -> 37.8k; cached = 30100 / 37802 = 79.6% -> 80%
const costTurn = { input_tokens: 2, output_tokens: 31, cache_read_input_tokens: 30100, cache_creation_input_tokens: 7700, model: 'claude-x' }
const costTotals = {
  tokens: { input: 2, output: 31, cacheRead: 30100, cacheWrite: 7700 },
  turns: 1, lastUsd: 0.04, byModel: {},
}
test('fmtTokens: under 1000 is as is, then k, then M', () => {
  expect(fmtTokens(999)).toBe('999')
  expect(fmtTokens(1000)).toBe('1.0k')
  expect(fmtTokens(82600)).toBe('82.6k')
  expect(fmtTokens(1_240_000)).toBe('1.24M')
  expect(fmtTokens(999_950)).toBe('1.00M')
})

test('fmtUsd: cents, four decimals below one cent, zero', () => {
  expect(fmtUsd(0.004)).toBe('$0.0040')
  expect(fmtUsd(3.4712)).toBe('$3.47')
  expect(fmtUsd(0)).toBe('$0.00')
  expect(fmtUsd(0.19)).toBe('$0.19')
})

test('cachedPct: cache read share, 0 on zero denominator', () => {
  expect(cachedPct({ input: 51000, output: 30100, cacheRead: 1100000, cacheWrite: 60000 })).toBe(91)
  expect(cachedPct(emptyTokens())).toBe(0)
})

test('totalTokens sums all four counters', () => {
  expect(totalTokens({ input: 51000, output: 30100, cacheRead: 1100000, cacheWrite: 60000 })).toBe(1241100)
})

test('addUsage twice sums tokens and per-model, without mutating input', () => {
  const base = emptyTotals()
  Object.freeze(base.tokens)
  Object.freeze(base.byModel)
  Object.freeze(base)
  const once = addUsage(base, turn)
  const twice = addUsage(once, turn)
  expect(twice.tokens).toEqual({ input: 10000, output: 3200, cacheRead: 165200, cacheWrite: 2600 })
  expect(twice.byModel['claude-x']).toEqual({ input: 10000, output: 3200, cacheRead: 165200, cacheWrite: 2600 })
  expect(twice.turns).toBe(0)
  expect(base.tokens).toEqual(emptyTokens())
  expect(base.byModel).toEqual({})
})

test('formatFooter is one line: session cost then per-category tokens/cost', () => {
  expect(formatFooter(costTurn, costTotals, { turn: 0.04, session: 1.41, day: 0.29, month: 12.5 })).toBe(
    'Session Cost: 1.41$ | NewTokens: 33/0.0005$ | CachedReadTokens: 30.1k/0.0094$ | CachedWriteTokens: 7.7k/0.03$ | Cache Hit Rate: 80%',
  )
})

test('formatFooter emoji style marks each pair and adds turn cost, context and time', () => {
  expect(formatFooter(costTurn, costTotals, { turn: 0.04, session: 1.41, day: 0.29, month: 12.5 }, { style: 'emoji', ctxPct: 41, ms: 185_000 })).toBe(
    '💰 Session 1.41$ · 🔄 Turn 0.04$ | 🆕 New 33/0.0005$ | 📖 Cache read 30.1k/0.0094$ | 📝 Cache write 7.7k/0.03$ | 🎯 Hit 80% | 🧠 Ctx 41% | 🕒 3m 05s',
  )
})

test('formatFooter emoji style with cost null has no $ and leaves out what it was not given', () => {
  expect(formatFooter(costTurn, costTotals, null, { style: 'emoji' })).toBe(
    '🆕 New 33 | 📖 Cache read 30.1k | 📝 Cache write 7.7k | 🎯 Hit 80%',
  )
})

test('fmtDuration: seconds, then minutes, then hours', () => {
  expect(fmtDuration(400)).toBe('0s')
  expect(fmtDuration(12_000)).toBe('12s')
  expect(fmtDuration(65_000)).toBe('1m 05s')
  expect(fmtDuration(3_720_000)).toBe('1h 02m')
})

test('formatFooter with cost null shows token counts only and no $', () => {
  const out = formatFooter(costTurn, costTotals, null)
  expect(out).toBe('NewTokens: 33 | CachedReadTokens: 30.1k | CachedWriteTokens: 7.7k | Cache Hit Rate: 80%')
})

test('formatFooter shows four decimals for sub-cent parts', () => {
  const out = formatFooter(costTurn, costTotals, { turn: 0.0025, session: 0.002, day: null, month: null })
  expect(out.startsWith('Session Cost: 0.0020$ | ')).toBe(true)
  expect(out).toContain('CachedReadTokens: 30.1k/0.0006$')
  expect(out).not.toContain('Today')
  expect(out).not.toContain('Month')
})

test('splitCost parts sum to the turn total', () => {
  const sum = (p: { read: number; write: number; input: number; output: number }) => p.read + p.write + p.input + p.output
  expect(Math.abs(sum(splitCost(costTurn, 0.04)) - 0.04)).toBeLessThan(1e-12)
  expect(Math.abs(sum(splitCost(turn, 0.19)) - 0.19)).toBeLessThan(1e-12)
})

test('splitCost with zero tokens returns zeros', () => {
  const empty = { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, model: 'claude-x' }
  expect(splitCost(empty, 0.5)).toEqual({ read: 0, write: 0, input: 0, output: 0 })
})

test('splitCost gives output the largest share when output dominates', () => {
  const outputHeavy = { input_tokens: 1000, output_tokens: 1000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, model: 'claude-x' }
  const parts = splitCost(outputHeavy, 1)
  expect(parts.output).toBeGreaterThan(parts.input)
  expect(parts.output).toBeGreaterThan(parts.read)
  expect(parts.output).toBeGreaterThan(parts.write)
  expect(Math.abs(parts.output - 5 / 6)).toBeLessThan(1e-12)
})

test('formatTable has a model row, the total row and the session line', () => {
  const one = { input: 5000, output: 1600, cacheRead: 82600, cacheWrite: 1300 }
  const totals = { tokens: one, turns: 1, lastUsd: 0.19, byModel: { 'claude-x': one } }
  const out = formatTable(totals, 0.19, 11.02)
  expect(out).toContain('| claude-x | 5.0k | 82.6k | 1.3k | 1.6k |')
  expect(out).toContain('| **total** | 5.0k | 82.6k | 1.3k | 1.6k |')
  expect(out).toContain('Session: 1 turns · $0.19 · cached 93% · today $11.02')
})

test('formatTable with empty byModel shows only the total row and no cost', () => {
  const out = formatTable(emptyTotals(), null, null)
  expect(out).toContain('| **total** | 0 | 0 | 0 | 0 |')
  expect(out).not.toContain('| claude-x |')
  expect(out).toContain('Session: 0 turns · cost n/a · cached 0%')
})
