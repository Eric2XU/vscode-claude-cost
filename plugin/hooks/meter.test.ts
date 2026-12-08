import type { SessionUsage } from 'claude-code'
import { expect, mock, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { On } from 'claude-code'

type Usage = { input_tokens: number; output_tokens: number; cache_read_input_tokens: number; cache_creation_input_tokens: number; model: string }

const turn1: Usage = { input_tokens: 5000, output_tokens: 1600, cache_read_input_tokens: 82600, cache_creation_input_tokens: 1300, model: 'm-a' }
const turn2: Usage = { input_tokens: 100, output_tokens: 400, cache_read_input_tokens: 90000, cache_creation_input_tokens: 0, model: 'm-a' }

type Write = { path: string; text: string }
type World = { logs: Write[]; files: Map<string, string> }
type Cost = { usd: number | null | 'throw'; failLog?: boolean }

// Stands for the engine beneath the plugin: turn.complete's bottom, the session reads, and file writes.
function world(on: On, cost: Cost): World {
  const w: World = { logs: [], files: new Map() }
  mock.store(on)
  mock.env(on, { USERPROFILE: 'C:/Users/t' })
  mock.clock(on, { now: Date.UTC(2026, 9, 8, 12) })
  on('turn.complete', ($, e) => ({ text: e.answer, usage: e.usage }))
  on('session.id', () => ({ value: 'sess-1' }))
  on('session.cwd', () => ({ value: 'C:/work' }))
  on('session.version', () => ({ value: { version: '9.9.9' } }))
  on('session.usage', () => {
    if (cost.usd === 'throw') throw new Error('usage unavailable')
    const value = {
      startedAt: 0,
      context: { tokens: 41000, window: 100000, percent: 41 },
      rateLimits: [{ kind: 'five_hour', percentUsed: 12.5 }],
      ...(cost.usd === null ? {} : { cost: { usd: cost.usd } }),
    } as unknown as SessionUsage
    return { value }
  })
  on('fs.write', (_$, e) => {
    if (e.path.includes('trace-')) return { value: undefined }
    if (cost.failLog) throw new Error('disk full')
    const path = e.path.replaceAll('\\', '/')
    w.logs.push({ path, text: e.text })
    w.files.set(path, e.text)
    return { value: undefined }
  })
  return w
}

const complete = ($: Engine, usage?: Usage, agentId?: string, reason: 'answer' | 'aborted' = 'answer') =>
  $.turn.complete({
    answer: 'hello',
    durationMs: 12_000,
    isAborted: reason === 'aborted',
    turnId: 't',
    reason,
    ...(usage ? { usage } : {}),
    ...(agentId ? { agentId } : {}),
  })

// Every event in the session's log, across its chunk files, oldest first.
function events(w: World): Record<string, any>[] {
  return [...w.files.entries()]
    .filter(([p]) => p.includes('/logs/sess-1/'))
    .sort(([a], [b]) => a.localeCompare(b))
    .flatMap(([, text]) => text.split('\n').filter(Boolean).map(l => JSON.parse(l)))
}

test('two turns sum into the footer and the log', async ($, on) => {
  const cost: Cost = { usd: 0.19 }
  const w = world(on, cost)
  const first = await complete($, turn1)
  cost.usd = 0.25
  const second = await complete($, turn2)

  expect(first.text.startsWith('💰 Session 0.19$ · 🔄 Turn 0.19$ | 🆕 New ')).toBe(true)
  expect(first.text).toContain('🧠 Ctx 41%')
  expect(first.text).toContain('🕒 12s')
  expect(second.text).toContain('💰 Session 0.25$ · 🔄 Turn 0.06$')
  expect(second.text).toContain('🕒 12s')
  const turns = events(w).filter(e => e.ev === 'turn')
  expect(turns.map(e => e.n)).toEqual([1, 2])
  expect(turns.at(-1)?.usd).toEqual({ before: 0.19, after: 0.25, turn: 0.06 })
  expect(turns.at(-1)?.tokens).toEqual({ input: 100, output: 400, cacheRead: 90000, cacheWrite: 0 })
})

test('plain style keeps the original footer wording', { options: { style: 'plain' } }, async ($, on) => {
  world(on, { usd: 0.19 })
  const r = await complete($, turn1)
  expect(r.text.startsWith('Session Cost: 0.19$ | NewTokens: ')).toBe(true)
  expect(r.text).not.toContain('🧠')
})

test('a subagent turn adds tokens but shows no footer', async ($, on) => {
  const w = world(on, { usd: 0.1 })
  const sub = await complete($, turn1, 'agent-1')
  expect(sub.text).toBe('hello')
  expect(events(w).map(e => e.ev)).toEqual(['agent'])

  const main = await complete($, turn2)
  expect(main.text).toContain('🆕 New 7.1k')
  const turn = events(w).find(e => e.ev === 'turn')
  expect(turn?.n).toBe(1)
  expect(turn?.subagent).toMatchObject({ turns: 1 })
})

test('subagent tokens join the next main turn footer and log, then reset', async ($, on) => {
  const w = world(on, { usd: 0.1 })
  await complete($, turn1, 'agent-1')
  const main = await complete($, turn2)
  // 100+400 own + 5000+1600 subagent; 90k + 82.6k read; 1.3k write
  expect(main.text).toContain('🆕 New 7.1k')
  expect(main.text).toContain('📖 Cache read 172.6k')
  expect(main.text).toContain('📝 Cache write 1.3k')

  const turn = events(w).find(e => e.ev === 'turn')
  expect(turn?.tokens.input).toBe(100) // the main loop's own
  expect(turn?.subagent).toEqual({ turns: 1, tokens: { input: 5000, output: 1600, cacheRead: 82600, cacheWrite: 1300 } })

  const next = await complete($, turn2)
  expect(next.text).toContain('🆕 New 500')
  expect(events(w).filter(e => e.ev === 'turn').at(-1)?.subagent).toBeNull()
})

test('a turn with no usage leaves totals alone, logs it, and does not throw', async ($, on) => {
  const w = world(on, { usd: 1 })
  const r = await complete($, undefined, undefined, 'aborted')
  expect(r.text).toBe('hello')
  const ev = events(w)
  expect(ev.length).toBe(1)
  expect(ev[0]).toMatchObject({ ev: 'turn_nousage', reason: 'aborted', usdGrowth: 1 })
})

test('a failing cost read still counts tokens and logs the failure', async ($, on) => {
  const w = world(on, { usd: 'throw' })
  const r = await complete($, turn1)
  expect(r.text).toContain('🆕 New 6.6k')
  expect(r.text).not.toContain('$')
  expect(events(w).find(e => e.ev === 'turn')?.usd).toBeNull()
  expect(events(w).filter(e => e.ev === 'anomaly').map(e => e.kind)).toEqual(['usage_read_failed'])
})

test('missing cost shows tokens only and logs usd null', async ($, on) => {
  const w = world(on, { usd: null })
  const r = await complete($, turn1)
  expect(r.text).toContain('🆕 New ')
  expect(r.text).not.toContain('$')
  expect(events(w).find(e => e.ev === 'turn')?.usd).toBeNull()
  expect(events(w).filter(e => e.ev === 'anomaly').map(e => e.kind)).toEqual(['no_cost'])
})

test('file-only keeps the reply untouched but still writes the log', { options: { display: 'file-only' } }, async ($, on) => {
  const w = world(on, { usd: 0.5 })
  const r = await complete($, turn1)
  expect(r.text).toBe('hello')
  expect(events(w).map(e => e.ev)).toEqual(['turn'])
})

test('a turn line holds costs, split, context, rate limits and tool counts, never text', async ($, on) => {
  const w = world(on, { usd: 0.19 })
  on('tool.call', () => ({ result: { isError: false, text: 'ok' } }) as never)
  await $.tool.call({ tool: 'Read', file_path: 'C:/secret/notes.txt' } as never).catch(() => undefined)
  await $.tool.call({ tool: 'Read', file_path: 'C:/secret/other.txt' } as never).catch(() => undefined)
  await complete($, turn1)

  const log = w.logs.at(-1)
  expect(log?.path).toBe('C:/Users/t/.claude/cost-meter/logs/sess-1/0001.jsonl')
  expect(log?.text).not.toContain('hello')
  expect(log?.text).not.toContain('secret')
  const turn = events(w).find(e => e.ev === 'turn')
  expect(turn).toMatchObject({ v: 1, n: 1, reason: 'answer', ms: 12_000, model: 'm-a', idleMs: null, hitPct: 93 })
  expect(turn?.usd).toEqual({ before: 0, after: 0.19, turn: 0.19 })
  const split = turn?.split
  expect(Math.abs(split.read + split.write + split.input + split.output - 0.19)).toBeLessThan(1e-5)
  expect(turn?.context).toEqual({ tokens: 41000, window: 100000, pct: 41 })
  expect(turn?.rateLimits).toEqual([{ kind: 'five_hour', pct: 12.5, resetsAt: null }])
  expect(turn?.tools).toEqual({ Read: 2 })
})

test('a falling session total is logged as an anomaly and costs the turn nothing', async ($, on) => {
  const cost: Cost = { usd: 0.5 }
  const w = world(on, cost)
  await complete($, turn1)
  cost.usd = 0.4
  await complete($, turn2)
  const ev = events(w)
  expect(ev.filter(e => e.ev === 'anomaly')).toEqual([expect.objectContaining({ kind: 'negative_delta', before: 0.5, after: 0.4 })])
  expect(ev.filter(e => e.ev === 'turn').at(-1)?.usd.turn).toBe(0)
})

test('chunks roll at 50 lines into the next file', async ($, on) => {
  const w = world(on, { usd: 0.1 })
  for (let i = 0; i < 51; i++) await complete($, turn2)
  const paths = [...new Set(w.logs.map(l => l.path.split('/').at(-1)))]
  expect(paths).toEqual(['0001.jsonl', '0002.jsonl'])
  expect(w.files.get('C:/Users/t/.claude/cost-meter/logs/sess-1/0001.jsonl')?.trim().split('\n').length).toBe(50)
  expect(events(w).length).toBe(51)
})

test('failed log writes keep their lines for the next write', async ($, on) => {
  const cost: Cost = { usd: 0.1, failLog: true }
  const w = world(on, cost)
  await complete($, turn1)
  expect(w.logs.length).toBe(0)
  cost.failLog = false
  await complete($, turn2)
  expect(events(w).filter(e => e.ev === 'turn').map(e => e.n)).toEqual([1, 2])
})

test('session start grooms old logs once a day, never the running session', async ($, on) => {
  const w = world(on, { usd: 0.05 })
  const now = Date.UTC(2026, 9, 8, 12)
  const DAY = 86_400_000
  const base = 'C:/Users/t/.claude/cost-meter'
  const tree: Record<string, { name: string; kind: string; size: number; mtimeMs: number; isLink: boolean }[]> = {
    [`${base}/logs`]: [
      { name: 'old-1', kind: 'dir', size: 0, mtimeMs: 0, isLink: false },
      { name: 'mixed', kind: 'dir', size: 0, mtimeMs: 0, isLink: false },
      { name: 'sess-1', kind: 'dir', size: 0, mtimeMs: 0, isLink: false },
    ],
    [`${base}/logs/old-1`]: [{ name: '0001.jsonl', kind: 'file', size: 9, mtimeMs: now - 40 * DAY, isLink: false }],
    [`${base}/logs/mixed`]: [
      { name: '0001.jsonl', kind: 'file', size: 9, mtimeMs: now - 40 * DAY, isLink: false },
      { name: '0002.jsonl', kind: 'file', size: 9, mtimeMs: now - 2 * DAY, isLink: false },
    ],
    [base]: [{ name: 'readme.txt', kind: 'file', size: 9, mtimeMs: now - 90 * DAY, isLink: false }],
  }
  const removed: string[] = []
  on('fs.list', (_$, e) => ({ value: (tree[(e.path ?? '').replaceAll('\\', '/')] ?? []) as never }))
  on('fs.remove', (_$, e) => {
    removed.push(e.path.replaceAll('\\', '/').replace(`${base}/`, ''))
    return { value: undefined }
  })
  on('session.start', (_$, e) => ({ cwd: e.cwd }))
  on('command.register', () => ({ value: { command: 'meter' } }))

  await $.session.start({ source: 'startup', cwd: 'C:/work' } as never)
  expect(removed).toEqual(['logs/old-1/0001.jsonl', 'logs/old-1'])
  expect(events(w).find(e => e.ev === 'groom')).toMatchObject({ days: 30, sessions: 1, files: 1 })

  removed.length = 0
  await $.session.start({ source: 'startup', cwd: 'C:/work' } as never)
  expect(removed).toEqual([]) // already ran today
})

test('retention keep never deletes', { options: { retention: 'keep' } }, async ($, on) => {
  world(on, { usd: 0.05 })
  const removed: string[] = []
  on('fs.list', () => ({ value: [{ name: '0001.jsonl', kind: 'file', size: 1, mtimeMs: 0, isLink: false }] as never }))
  on('fs.remove', (_$, e) => {
    removed.push(e.path)
    return { value: undefined }
  })
  on('session.start', (_$, e) => ({ cwd: e.cwd }))
  on('command.register', () => ({ value: { command: 'meter' } }))
  await $.session.start({ source: 'startup', cwd: 'C:/work' } as never)
  expect(removed).toEqual([])
})

test('session start and end bracket the log and reconcile the books', async ($, on) => {
  const cost: Cost = { usd: 0.05 }
  const w = world(on, cost)
  on('session.start', (_$, e) => ({ cwd: e.cwd }))
  on('session.end', (_$, e) => ({ sessionId: e.sessionId }))
  on('command.register', () => ({ value: { command: 'meter' } }))
  await $.session.start({ source: 'startup', cwd: 'C:/work' } as never)
  cost.usd = 0.2
  await complete($, turn1)
  cost.usd = 0.23 // spend after the last turn: no footer showed it
  await $.session.end({ reason: 'prompt_input_exit', sessionId: 'sess-1', resume: {} } as never)

  const ev = events(w)
  expect(ev[0]).toMatchObject({ ev: 'start', plugin: '1.0.0', schema: 1, engine: '9.9.9', turnsSoFar: 0, usd: 0.05 })
  expect(ev.find(e => e.ev === 'turn')?.usd).toEqual({ before: 0.05, after: 0.2, turn: 0.15 })
  expect(ev.find(e => e.ev === 'end')).toMatchObject({ reason: 'prompt_input_exit', turns: 1, baselineUsd: 0.05, sumTurnUsd: 0.15, writeFailures: 0 })
  const kinds = ev.filter(e => e.ev === 'anomaly').map(e => e.kind)
  expect(kinds).toEqual(['unabsorbed_spend'])
})
