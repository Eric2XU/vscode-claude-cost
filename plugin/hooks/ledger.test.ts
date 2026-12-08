import { expect, test } from 'claude-code/testing'
import { CHUNK_LINES, MAX_BUFFERED, addLines, afterWrite, chunkName, chunkText, emptyLog, endAnomalies, line, logFor, retentionDays, staleChunks, turnAnomalies } from './ledger'

test('chunk names sort in write order', () => {
  expect(chunkName(1)).toBe('0001.jsonl')
  expect(chunkName(12)).toBe('0012.jsonl')
})

test('a chunk is its lines, each ended by a newline', () => {
  expect(chunkText(['a', 'b'])).toBe('a\nb\n')
  expect(chunkText([])).toBe('')
})

test('a full chunk is closed after its write; a short one stays open', () => {
  const short = addLines(emptyLog('s'), ['x'])
  expect(afterWrite(short)).toEqual(short)
  const full = addLines(emptyLog('s'), Array.from({ length: CHUNK_LINES }, (_, i) => String(i)))
  expect(afterWrite(full)).toMatchObject({ seq: 2, lines: [] })
})

test('held lines are capped and the overflow counted', () => {
  const s = addLines(emptyLog('s'), Array.from({ length: MAX_BUFFERED + 3 }, (_, i) => String(i)))
  expect(s.lines.length).toBe(MAX_BUFFERED)
  expect(s.lines[0]).toBe('3')
  expect(s.dropped).toBe(3)
})

test('a log held for another session id starts over', () => {
  const held = { ...emptyLog('old'), seq: 4, sumTurnUsd: 2 }
  expect(logFor(held, 'old')).toBe(held)
  expect(logFor(held, 'new')).toEqual(emptyLog('new'))
  expect(logFor(undefined, 'new')).toEqual(emptyLog('new'))
})

test('a line is versioned, timestamped JSON', () => {
  expect(JSON.parse(line({ ev: 'x', n: 1 }, Date.UTC(2026, 0, 2)))).toEqual({ v: 1, t: '2026-01-02T00:00:00.000Z', ev: 'x', n: 1 })
})

test('turn anomalies: none, no cost, a falling total', () => {
  expect(turnAnomalies(0.2, 0.1)).toEqual([])
  expect(turnAnomalies(null, 0.1)).toEqual([{ ev: 'anomaly', kind: 'no_cost' }])
  expect(turnAnomalies(0.1, 0.2)).toEqual([{ ev: 'anomaly', kind: 'negative_delta', before: 0.2, after: 0.1 }])
})

const DAY = 86_400_000
const f = (name: string, ageDays: number, kind = 'file') => ({ name, kind, mtimeMs: 100 * DAY - ageDays * DAY })
const cutoff = 100 * DAY - 30 * DAY

test('retention option: days, keep, and a bad value falls back to 30', () => {
  expect(retentionDays('7')).toBe(7)
  expect(retentionDays('keep')).toBe(0)
  expect(retentionDays('banana')).toBe(30)
  expect(retentionDays(undefined)).toBe(30)
})

test('a session folder goes only when its newest chunk is past the cutoff', () => {
  expect(staleChunks([f('0001.jsonl', 40), f('0002.jsonl', 35)], cutoff)).toEqual(['0001.jsonl', '0002.jsonl'])
  expect(staleChunks([f('0001.jsonl', 40), f('0002.jsonl', 2)], cutoff)).toEqual([])
  expect(staleChunks([], cutoff)).toEqual([])
})

test('only chunk files are selected from a log folder, nothing else', () => {
  expect(staleChunks([f('0001.jsonl', 40), f('notes.txt', 40), f('sub', 40, 'dir')], cutoff)).toEqual(['0001.jsonl'])
})

test('end anomalies: books that add up raise none', () => {
  const s = { ...emptyLog('s'), baselineUsd: 0.1, sumTurnUsd: 0.4 }
  expect(endAnomalies(s, 0.5, 0.5, undefined)).toEqual([])
})

test('end anomalies: a gap, spend after the last turn, and pending subagent tokens', () => {
  const s = { ...emptyLog('s'), baselineUsd: 0.1, sumTurnUsd: 0.3 }
  const pending = { input: 1, output: 0, cacheRead: 0, cacheWrite: 0 }
  expect(endAnomalies(s, 0.5, 0.6, pending).map(a => a.kind)).toEqual(['unreconciled', 'unabsorbed_spend', 'pending_at_end'])
})
