import type { EngineInterface, Register } from 'claude-code'

import type { LogState, Totals } from '../types'
import { addTokens, addUsage, cachedPct, emptyTokens, emptyTotals, formatFooter, formatTable, splitCost, tokensOf, withPending } from './format'
import type { FooterStyle, TurnTokens } from './format'
import { DAY_MS, LOG_SCHEMA, MAX_REMOVALS, PLUGIN_VERSION, addLines, afterWrite, chunkName, chunkText, endAnomalies, isZero, line, logFor, r6, retentionDays, roundParts, staleChunks, turnAnomalies } from './ledger'
import type { DirEntry } from './ledger'
import type { LogEvent } from './ledger'

// plugin and key must be literals in source (claude plugin validate lists them)
const TOTALS = { plugin: 'cost-meter', key: 'totals' } as const
const LOG = { plugin: 'cost-meter', key: 'log' } as const
const SAFE_ID = /^[\w-]+$/ // never let an odd session id steer a path

const pad = (n: number) => String(n).padStart(2, '0')
const dayKey = (ms: number) => {
  const d = new Date(ms)
  return `day:${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}
const monthKey = (ms: number) => {
  const d = new Date(ms)
  return `month:${d.getFullYear()}-${pad(d.getMonth() + 1)}`
}

// Adds to a running total in $.store (local, no model call); null when the store is unavailable.
async function bump($: EngineInterface, key: string, add: number): Promise<number | null> {
  try {
    const held = await $.store.get(key)
    const next = (typeof held === 'number' ? held : 0) + add
    await $.store.set(key, next)
    return next
  } catch {
    return null
  }
}

async function baseDir($: EngineInterface): Promise<string | null> {
  const home = (await $.env.get('USERPROFILE')) ?? (await $.env.get('HOME'))
  return home ? `${home}/.claude/cost-meter` : null
}

// The prompt cache as newer engines report it on $.session.usage(); absent on older ones, so read loosely.
type CacheReading = { isWarm?: boolean; ttl?: string; lastMissCauses?: string[]; recacheTokens?: number }

// One $.session.usage() read, cut to what the footer and log keep. No model call.
type Reading = {
  usd: number | null
  startedAt: number | null
  context: { tokens: number | null; window: number | null; pct: number | null } | null
  rateLimits: { kind: string; pct: number; resetsAt: string | null }[]
  cache: { ttl: string | null; warm: boolean | null; missCauses: string[] | null; recacheTokens: number | null } | null
}

async function readUsage($: EngineInterface): Promise<Reading | null> {
  try {
    const u = await $.session.usage()
    const pc = (u as { promptCache?: CacheReading }).promptCache
    return {
      usd: u.cost?.usd ?? null,
      startedAt: u.startedAt ?? null,
      context: u.context ? { tokens: u.context.tokens ?? null, window: u.context.window ?? null, pct: u.context.percent ?? null } : null,
      rateLimits: (u.rateLimits ?? []).map(l => ({ kind: l.kind, pct: l.percentUsed, resetsAt: l.resetsAt ?? null })),
      cache: pc
        ? { ttl: pc.ttl ?? null, warm: pc.isWarm ?? null, missCauses: pc.lastMissCauses ?? null, recacheTokens: pc.recacheTokens ?? null }
        : null,
    }
  } catch {
    return null
  }
}

// Log updates run one at a time: subagent turns, compactions and main turns can end together.
// Module state, so a reload starts a fresh queue.
let queue: Promise<void> = Promise.resolve()

// Adds events to this session's log and rewrites its open chunk. `step` gets the held log state and returns
// it updated, with the events to add. Local file and state work only: no model call. Never throws.
async function record($: EngineInterface, step: (s: LogState, now: number) => [LogState, LogEvent[]]): Promise<void> {
  const run = async () => {
    try {
      const sessionId = await $.session.id()
      const dir = await baseDir($)
      if (!SAFE_ID.test(sessionId) || !dir) return
      const now = await $.clock.now()
      const [stepped, events] = step(logFor((await $.state.get(LOG)).value, sessionId), now)
      let s = addLines(stepped, events.map(ev => line(ev, now)))
      try {
        await $.fs.write(`${dir}/logs/${sessionId}/${chunkName(s.seq)}`, chunkText(s.lines))
        s = afterWrite(s)
      } catch {
        s = { ...s, failed: s.failed + 1 } // the lines stay held and go out with the next write
      }
      await $.state.set(LOG, s)
    } catch {
      // the log is best effort; it must never break a session
    }
  }
  queue = queue.then(run)
  return queue
}

// Deletes this plugin's own log chunks older than `days`; never the running session's. Needs an engine
// whose $.fs can remove (Claude Code 2.1.339 and later); on an older one the first remove throws and the run
// ends quietly. Returns what it removed. Never throws.
async function groom($: EngineInterface, days: number, currentId: string): Promise<{ sessions: number; files: number }> {
  const out = { sessions: 0, files: 0 }
  try {
    const dir = await baseDir($)
    if (!dir || !(days > 0)) return out
    const cutoff = (await $.clock.now()) - days * DAY_MS
    const list = async (path: string): Promise<DirEntry[]> => {
      try {
        return await $.fs.list(path)
      } catch {
        return [] // not there yet
      }
    }

    const logs = `${dir}/logs`
    for (const s of await list(logs)) {
      if (out.files >= MAX_REMOVALS) break
      if (s.kind !== 'dir' || !SAFE_ID.test(s.name) || s.name === currentId) continue
      const folder = `${logs}/${s.name}`
      const files = await list(folder)
      const stale = staleChunks(files, cutoff)
      for (const name of stale) {
        await $.fs.remove(`${folder}/${name}`)
        out.files++
      }
      if (stale.length && stale.length === files.length) {
        await $.fs.remove(folder).catch(() => undefined) // a folder with anything else in it stays
        out.sessions++
      }
    }
  } catch {
    // retention is best effort; it must never break a session
  }
  return out
}

export const register: Register = (on, options) => {
  const showText = options.display !== 'file-only'
  const keepDays = retentionDays(options.retention)
  const style: FooterStyle = options.style === 'plain' ? 'plain' : 'emoji'

  // Tool calls since the last main turn, by name only (never arguments). Held in memory: a reload starts them over.
  let tools: Record<string, number> = {}

  on('session.start', async ($, e, next) => {
    const r = await next(e)
    try {
      await $.command.register({ name: 'meter', description: 'Show token/cost breakdown for this session' })
    } catch {
      // the footer and the log go on without /meter
    }
    try {
      // Baseline the cost ledger so spend from before this load (resume, mid-session enable) isn't booked as one turn.
      let held = (await $.state.get(TOTALS)).value ?? emptyTotals()
      const reading = await readUsage($)
      if (held.turns === 0 && reading?.usd != null) {
        held = { ...held, lastUsd: reading.usd }
        await $.state.set(TOTALS, held)
      }
      let engine: string | null = null
      try {
        engine = (await $.session.version()).version
      } catch {
        // older hosts
      }
      const ledgerUsd = held.lastUsd
      await record($, s => [
        { ...s, baselineUsd: s.baselineUsd ?? ledgerUsd },
        [{
          ev: 'start', plugin: PLUGIN_VERSION, schema: LOG_SCHEMA, engine, turnsSoFar: held.turns,
          usd: reading?.usd ?? null, startedAt: reading?.startedAt ?? null, cacheTtl: reading?.cache?.ttl ?? null,
        }],
      ])

      // Once a day across sessions: drop logs past the retention.
      const today = dayKey(await $.clock.now())
      if (keepDays > 0 && (await $.store.get('groom:last')) !== today) {
        await $.store.set('groom:last', today)
        const sessionId = await $.session.id()
        const gone = await groom($, keepDays, sessionId)
        if (gone.files > 0) await record($, s => [s, [{ ev: 'groom', days: keepDays, sessions: gone.sessions, files: gone.files }]])
      }
    } catch {
      // the meter must never break a session
    }
    return r
  })

  // Counts only; never judges the call. A failure here passes the call on untouched.
  on('tool.call', async ($, e, next) => {
    const name = String(e.tool).slice(0, 80)
    tools[name] = (tools[name] ?? 0) + 1
    return next(e)
  }).catch(($, e, next) => next(e))

  on('turn.complete', async ($, e, next) => {
    const r = await next(e) // let the engine finish first
    try {
      const own = e.usage ?? r.usage
      const held = (await $.state.get(TOTALS)).value ?? emptyTotals()

      if (e.agentId) {
        if (own) {
          // its cost shows up in the parent turn's growth, so its tokens join that turn's footer
          const totals = addUsage(held, own) // all turns, subagents too
          await $.state.set(TOTALS, { ...totals, pending: addTokens(totals.pending ?? emptyTokens(), tokensOf(own)) })
        }
        await record($, s => [
          { ...s, pendingTurns: s.pendingTurns + 1 },
          [{ ev: 'agent', agentId: e.agentId, turnId: e.turnId, reason: e.reason, ms: e.durationMs, model: own?.model ?? null, tokens: own ? tokensOf(own) : null }],
        ])
        return r // no footer for subagent turns
      }

      if (!own) {
        // interrupted or failed with nothing counted: any spend it made lands in the next turn's growth
        const reading = await readUsage($)
        const growth = reading?.usd != null ? r6(reading.usd - held.lastUsd) : null
        await record($, s => [s, [{ ev: 'turn_nousage', turnId: e.turnId, reason: e.reason, ms: e.durationMs, usdGrowth: growth }]])
        return r
      }

      const pending = held.pending
      const u: TurnTokens = withPending(own, pending)
      let totals: Totals = { ...addUsage(held, own), turns: held.turns + 1, pending: emptyTokens() }

      // authoritative session total; the turn's cost is its growth, subagents included
      const reading = await readUsage($)
      const usd = reading?.usd ?? null
      const prevUsd = held.lastUsd
      let turnUsd = 0
      if (usd !== null) {
        turnUsd = Math.max(0, usd - prevUsd)
        totals = { ...totals, lastUsd: usd }
      }

      const now = await $.clock.now()
      const day = await bump($, dayKey(now), turnUsd)
      const month = await bump($, monthKey(now), turnUsd)

      await $.state.set(TOTALS, totals)

      const cost = usd === null ? null : { turn: turnUsd, session: usd, day, month }
      const anomalies: LogEvent[] = reading === null ? [{ ev: 'anomaly', kind: 'usage_read_failed' }] : turnAnomalies(usd, prevUsd)

      const toolCounts = tools
      tools = {}
      const started = now - e.durationMs
      await record($, s => [
        { ...s, baselineUsd: s.baselineUsd ?? prevUsd, sumTurnUsd: r6(s.sumTurnUsd + turnUsd), pendingTurns: 0, lastEndAt: now },
        [{
          ev: 'turn', n: totals.turns, turnId: e.turnId, reason: e.reason, ms: e.durationMs, model: own.model,
          idleMs: s.lastEndAt === null ? null : Math.max(0, started - s.lastEndAt),
          tokens: tokensOf(own),
          subagent: isZero(pending) ? null : { turns: s.pendingTurns, tokens: pending },
          usd: usd === null ? null : { before: r6(prevUsd), after: r6(usd), turn: r6(turnUsd) },
          split: usd === null ? null : roundParts(splitCost(u, turnUsd)), // estimate: price-ratio weights
          hitPct: cachedPct(tokensOf(u)),
          context: reading?.context ?? null,
          rateLimits: reading?.rateLimits ?? [],
          cache: reading?.cache ?? null,
          tools: toolCounts,
        }, ...anomalies],
      ])

      if (!showText) return r
      const ctxPct = reading?.context?.pct ?? undefined
      return { ...r, text: formatFooter(u, totals, cost, { style, ctxPct, ms: e.durationMs }) } // shown beneath the answer; echoing r.text duplicated it
    } catch {
      return r
    }
  })

  on('session.compact', async ($, e, next) => {
    const r = await next(e)
    try {
      const at = { trigger: e.trigger, agentId: e.agentId ?? null }
      await record($, s => [s, [r.skip === undefined
        ? {
            ev: 'compact', ...at, tokensBefore: r.tokensBefore ?? null, tokensAfter: r.tokensAfter ?? null,
            usage: r.usage ? tokensOf(r.usage) : null,
          }
        : { ev: 'compact', ...at, skipped: true }]]) // the skip's reason is free text: not logged
    } catch {
      // best effort
    }
    return r
  }).catch(($, e, next) => next(e)) // observes only: a failure lets the compaction go on as the engine settled it

  on('session.end', async ($, e, next) => {
    try {
      const totals = (await $.state.get(TOTALS)).value ?? emptyTotals()
      const usd = (await readUsage($))?.usd ?? null
      await record($, s => [s, [
        {
          ev: 'end', reason: e.reason, turns: totals.turns, usd, ledgerUsd: r6(totals.lastUsd), baselineUsd: s.baselineUsd,
          sumTurnUsd: s.sumTurnUsd, writeFailures: s.failed, droppedLines: s.dropped,
        },
        ...endAnomalies(s, totals.lastUsd, usd, totals.pending),
      ]])
    } catch {
      // best effort
    }
    return next(e)
  })

  on('command.run', { command: 'meter' }, async $ => {
    try {
      const totals = (await $.state.get(TOTALS)).value ?? emptyTotals()
      const usd = (await $.session.usage()).cost?.usd ?? null
      const held = await $.store.get(dayKey(await $.clock.now()))
      const day = typeof held === 'number' ? held : null
      const dir = await baseDir($)
      const id = await $.session.id()
      const where = dir && SAFE_ID.test(id) ? `\n\nLog: ${dir}/logs/${id}/` : ''
      return { text: `${formatTable(totals, usd, day)}${where}` }
    } catch {
      return { text: 'meter: could not read session totals' }
    }
  })
}
