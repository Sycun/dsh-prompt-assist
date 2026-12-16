import { createHash } from 'node:crypto'

const count = value => Number.isSafeInteger(value) && value >= 0
export const validBudget = value => count(value) && value <= 100_000_000

function localDay(now) {
  return [now.getFullYear(), String(now.getMonth() + 1).padStart(2, '0'),
    String(now.getDate()).padStart(2, '0')].join('-')
}

function blank(date, budget = 0) {
  return { date, budget, input: 0, output: 0, requests: 0, hits: 0, unknown: 0, estimated: 0 }
}

// StorageDomain validates a record on reopen. A corrupt budget must not turn
// into unlimited access, and no additional fields are retained or sent back.
function parse(row) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(row?.date) || !validBudget(row.budget)) throw Error('Invalid usage')
  const result = blank(row.date, row.budget)
  for (const key of Object.keys(result)) {
    if (key === 'date') continue
    if (!count(row[key])) throw Error('Invalid usage')
    result[key] = row[key]
  }
  if (result.unknown > result.requests) throw Error('Invalid usage')
  return result
}

// DSH's inputTokens excludes cached reads and writes. Usage events are
// snapshots, so only the last complete provider snapshot counts.
export function tokenCounts(usage) {
  const { inputTokens, outputTokens, cacheReadTokens = 0, cacheWriteTokens = 0 } = usage ?? {}
  if (![inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens].every(count)) return
  const input = inputTokens + cacheReadTokens + cacheWriteTokens
  if (!count(input + outputTokens) || input + outputTokens === 0) return
  return { input, output: outputTokens }
}

// One host owns a domain. DSH serializes writes; serialize read/modify/write
// here as well so overlapping windows cannot spend the same remaining tokens.
export function createLedger(ctx, now = () => new Date()) {
  const profile = ctx.get?.('profileContext')?.name ?? 'default'
  const id = createHash('sha256').update(profile).digest('hex').slice(0, 16)
  let domain, closed = false
  let tail = Promise.resolve()
  function update(change) {
    if (closed) return Promise.reject(Error('Usage storage closed'))
    const job = tail.then(async () => {
      const date = localDay(now())
      domain ??= await ctx.storageDomain.open({
        name: 'prompt_assist_' + id, version: 1, tables: {},
        global: { initial: blank(date), schema: { parse } },
      })
      const saved = domain.global.get()
      const current = saved.date === date ? saved : blank(date, saved.budget)
      const next = change ? change(current) : current
      if (saved !== next) await domain.global.set(parse(next))
      return { ...next }
    })
    tail = job.catch(() => {})
    return job
  }
  return {
    read: () => update(),
    setBudget: budget => update(row => ({ ...row, budget })),
    hit: () => update(row => ({ ...row, hits: row.hits + 1 })),
    async reserve(inputEstimate, maximum) {
      let maxTokens = 0
      const stats = await update(row => {
        const remaining = row.budget ? row.budget - row.input - row.output - row.estimated : Infinity
        const available = Math.min(maximum, remaining - inputEstimate)
        if (available < 1) return row
        maxTokens = available
        // Record before dispatch. A crash or missing usage leaves the
        // provisional allocation visible as an estimate, never as actuals.
        return { ...row, requests: row.requests + 1, unknown: row.unknown + 1,
          estimated: row.estimated + inputEstimate + maxTokens }
      })
      return { date: stats.date, stats, maxTokens, estimate: inputEstimate + maxTokens }
    },
    settle(reservation, { started, tokens }) {
      return update(row => {
        if (reservation.date !== row.date || (started && !tokens)) return row
        const next = { ...row, unknown: row.unknown - 1, estimated: row.estimated - reservation.estimate }
        if (!started) return { ...next, requests: row.requests - 1 }
        return { ...next, input: row.input + tokens.input, output: row.output + tokens.output }
      })
    },
    async close() {
      closed = true
      await tail
      await domain?.close()
    },
  }
}
