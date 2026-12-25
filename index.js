import { createHash, randomUUID } from 'node:crypto'
import { BlockAssembler, createUserMessage } from '@deepseek-ai/dsh-llm'
import { createMemory } from './memory.js'
import { systemFor, modelInput, checkResult, partialSuffix } from './policy.js'
import { createLedger, tokenCounts, validBudget } from './usage.js'

export const name = 'prompt-assist'
export const inject = ['llm', 'connection', 'storageDomain']

function response(status, body) {
  return Response.json(body, { status, headers: { 'cache-control': 'no-store' } })
}

async function json(request, limit) {
  if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    return response(415, { status: 'input' })
  }
  try {
    const body = await request.text()
    if (body.length > limit) return response(413, { status: 'input' })
    return JSON.parse(body)
  } catch { return response(400, { status: 'input' }) }
}

function validId(value) {
  return typeof value === 'string' && !!value.trim() && value.length <= 256 && !/[\x00-\x1f]/.test(value)
}

// Caching is opt-in per client session. The digest includes all model-visible
// inputs and the selected route. Never persist drafts, suggestions or keys.
function createCache() {
  const items = new Map()
  function remove(key) {
    clearTimeout(items.get(key)?.timer)
    items.delete(key)
  }
  return {
    get: key => items.get(key)?.result,
    put(key, result) {
      if (!key || !['ready', 'keep'].includes(result.status)) return
      remove(key)
      if (items.size >= 64) remove(items.keys().next().value)
      const timer = setTimeout(() => remove(key), 60000)
      timer.unref()
      items.set(key, { result, timer })
    },
    clear() { for (const key of items.keys()) remove(key) },
  }
}

// DSH reports a failure directly on stream finish or inside a thrown LlmError.
// Return only a fixed status. Adapter errors may contain private details.
function modelFailure(error) {
  const code = error?.failure?.code ?? error?.code
  const status = error?.failure?.status ?? error?.status
  const missingPiKey = code === 'PI_AI_ERROR' && typeof error.message === 'string' &&
    error.message.startsWith('No API key for provider:')
  if (code === 'CLIENT_UPGRADE_REQUIRED') return 'upgrade'
  if (code === 'MODEL_UNSUPPORTED' || code === 'UNKNOWN_MODEL') return 'unsupported'
  if (status === 403) return 'forbidden'
  if (missingPiKey || status === 401 || ['AUTH', 'MISSING_CREDENTIAL', 'INVALID_CREDENTIAL',
    'ACCOUNT_SIGN_IN_REQUIRED', 'ACCOUNT_TOKEN_INVALID'].includes(code)) return 'credential'
  if (code === 'ACCOUNT_QUOTA' || code === 'QUOTA' || status === 402) return 'quota'
  if (code === 'RATE_LIMIT' || status === 429) return 'rate'
  if (code === 'TIMEOUT' || code === 'MESSAGES_IDLE' || code === 'MODEL_LISTING_TIMEOUT') return 'timeout'
  if (code === 'TRANSPORT') return 'network'
  if (code === 'STREAM_CLOSED') return 'incomplete'
  return 'model'
}

async function generate(llm, { provider, model, scope }, input, maxTokens, signal, receipt, delta) {
  const { draft, mode = 'rewrite', history = [] } = input
  signal.throwIfAborted()
  const call = await llm.prepareCall({ provider, model, maxTokens }, signal,
    (controls, info) => {
      const effort = info.reasoning?.efforts?.[0]?.id
      return {
        ...controls,
        maxTokens: Math.min(maxTokens, info.defaultMaxTokens ?? maxTokens),
        ...(effort === undefined ? {} : { reasoningEffort: effort }),
      }
    })
  signal.throwIfAborted()
  const message = createUserMessage({
    content: [{ type: 'text', text: JSON.stringify(input) }],
    source: { kind: 'dsh-prompt-assist' },
  })
  // Pi maps sessionId to the required x-opencode-session header. Derive it
  // from the editor's random scope, never from a DSH session or draft.
  const options = { ...call.config, system: systemFor(input), messages: [message], signal }
  if (provider === 'opencode' || provider === 'opencode-go') {
    options.sessionId = scope
      ? createHash('sha256').update('dsh-prompt-assist:' + provider + ':' + scope).digest('hex').slice(0, 32)
      : randomUUID()
  }
  const stream = call.stream(options)
  receipt.started = true
  const assembler = new BlockAssembler()
  const kinds = new Map()
  let finish, raw = '', shown = ''
  for await (const chunk of stream) {
    signal.throwIfAborted()
    if (finish !== undefined) return { status: 'invalid' }
    assembler.push(chunk)
    if (chunk.type === 'finish') finish = chunk.reason
    if (chunk.type === 'usage') receipt.tokens = tokenCounts(chunk.usage) ?? receipt.tokens
    if (!delta || mode === 'rewrite') continue
    if (chunk.type === 'block-start') kinds.set(chunk.index, chunk.blockType)
    if (chunk.type === 'reasoning-delta') kinds.set(chunk.index, 'reasoning')
    // Never interpolate a final result. Only provider text deltas can
    // produce a provisional preview; block-end is for final validation.
    if (chunk.type !== 'text-delta' || (kinds.get(chunk.index) ?? 'text') !== 'text') continue
    raw += chunk.text
    if (raw.length > 26000) return { status: 'invalid' }
    const next = partialSuffix(draft, raw, history, input) ?? ''
    if (next !== shown) {
      shown = next
      delta(next)
    }
  }
  signal.throwIfAborted()
  // BlockAssembler.finish alone falls back to "stop" for an interrupted stream.
  if (finish?.kind !== 'stop') return { status: finish?.kind === 'error' ? modelFailure(finish.failure) : 'incomplete' }
  const blocks = assembler.blocks()
  if (blocks.some(block => block.type !== 'text' && block.type !== 'reasoning')) return { status: 'invalid' }
  const text = blocks.filter(block => block.type === 'text').map(block => block.text).join('')
  return checkResult(draft, text, mode, history, input, true)
}

function ndjson(run, abort) {
  const encoder = new TextEncoder()
  let cancelled = false
  const body = new ReadableStream({
    async start(controller) {
      const send = event => {
        if (!cancelled) controller.enqueue(encoder.encode(JSON.stringify(event) + '\n'))
      }
      try {
        const result = await run(suffix => send({ type: 'delta', suffix }))
        send({ type: 'done', ...result })
      } catch { send({ type: 'done', status: 'storage', cached: false }) }
      finally { if (!cancelled) controller.close() }
    },
    cancel() { cancelled = true; abort.abort() },
  })
  return new Response(body, { headers: {
    'content-type': 'application/x-ndjson; charset=utf-8', 'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  } })
}

export function apply(ctx) {
  const lifetime = new AbortController()
  const ledger = createLedger(ctx)
  const memory = createMemory(ctx)
  const cache = createCache()
  // Mirror the DSH model directory invalidations. An unchanged provider/model
  // pair can now point to a different account or endpoint. Never read keys.
  let generation = 0
  function invalidate() {
    generation++
    cache.clear()
  }
  for (const event of ['credentials/record-updated', 'credentials/reference-updated',
    'settings/document-updated', 'llm/adapters-updated', 'llm/models-updated']) {
    ctx.on(event, invalidate)
  }
  const pending = new Set()
  ctx.effect(() => async () => {
    lifetime.abort()
    await Promise.allSettled(pending)
    cache.clear()
    memory.clear()
    await ledger.close()
  })

  // Connection admits only the owner to exact Fetch routes and propagates
  // disconnects. Never log provider errors, user text or usage-store contents.
  ctx.connection.fetch.register({
    path: '/api/dsh-prompt-assist/usage',
    methods: ['GET', 'POST'],
    requestBody: 'buffered',
    async fetch(request) {
      try {
        if (request.method === 'GET') return response(200, { stats: await ledger.read() })
        const value = await json(request, 256)
        if (value instanceof Response) return value
        if (!validBudget(value?.budget)) return response(400, { status: 'input' })
        return response(200, { stats: await ledger.setBudget(value.budget) })
      } catch { return response(503, { status: 'storage' }) }
    },
  })

  ctx.connection.fetch.register({
    path: '/api/dsh-prompt-assist/memory', methods: ['POST'], requestBody: 'buffered',
    async fetch(request) {
      const value = await json(request, 2048)
      if (value instanceof Response) return value
      const job = memory.manage(value, AbortSignal.any([lifetime.signal, request.signal]))
      pending.add(job)
      try { return response(200, await job) } finally { pending.delete(job) }
    },
  })

  async function preview(value, input, signal, deadline, delta) {
    const startedIn = generation
    const { mode = 'rewrite' } = input
    if (mode === 'next' && !input.history) return { status: 'keep', stats: await ledger.read(), cached: false }
    if (value.memory) {
      const summaries = await memory.recall(value.memory, input, signal)
      if (signal.aborted) return { status: 'timeout' }
      if (summaries.length) input = { ...input, memories: summaries }
    }
    const key = value.scope && createHash('sha256')
      .update(JSON.stringify([value.scope, value.provider, value.model, value.memory?.sessionId, value.memory?.source, input])).digest('hex')
    const found = cache.get(key)
    if (found) return { ...found, stats: await ledger.hit(), cached: true }
    // Approximate the input using UTF-8 bytes, including the system policy
    // and message framing. This is a local guard, not a provider billing cap.
    const size = Buffer.byteLength(systemFor(input)) + Buffer.byteLength(JSON.stringify(input))
    const limit = mode === 'next' || mode === 'complete' ? 512 * (input.count ?? 1) : 4608
    const reservation = await ledger.reserve(Math.ceil(size / 3) + 16, limit)
    if (!reservation.maxTokens) return { status: 'budget', stats: reservation.stats, cached: false }
    const receipt = { started: false }
    let result
    try {
      result = await generate(ctx.llm, value, input, reservation.maxTokens, signal, receipt, delta)
    } catch (error) {
      result = { status: deadline.aborted ? 'timeout' : modelFailure(error) }
    }
    const stats = await ledger.settle(reservation, receipt)
    if (input.memories?.length && ['ready', 'keep'].includes(result.status)) {
      const used = { user: 0, project: 0 }
      for (const row of input.memories) used[row.scope]++
      result = { ...result, memoryUsed: used }
    }
    if (!signal.aborted && startedIn === generation) cache.put(key, result)
    return { ...result, stats, cached: false }
  }

  ctx.connection.fetch.register({
    path: '/api/dsh-prompt-assist/preview',
    methods: ['POST'],
    requestBody: 'buffered',
    async fetch(request) {
      const value = await json(request, 26000)
      if (value instanceof Response) return value
      if (!validId(value?.provider) || !validId(value?.model)
          || (value.scope !== undefined && (typeof value.scope !== 'string' || !/^[a-f0-9]{32}$/i.test(value.scope)))
          || (value.stream !== undefined && typeof value.stream !== 'boolean')) {
        return response(400, { status: 'input' })
      }
      // The host resolves the session and obtains summaries. The client cannot supply memory text.
      if (value.selection && value.memories !== undefined) return response(400, { status: 'input' })
      const input = modelInput({ ...value, memories: undefined })
      if (!input) return response(400, { status: 'input' })
      if (lifetime.signal.aborted || request.signal.aborted) return response(503, { status: 'model' })
      const deadline = AbortSignal.timeout(input.mode === 'next' || input.mode === 'complete' ? 12000 : 35000)
      const abort = new AbortController()
      const signal = AbortSignal.any([request.signal, lifetime.signal, deadline, abort.signal])
      const run = async delta => {
        const job = preview(value, input, signal, deadline, delta)
        pending.add(job)
        try { return await job } finally { pending.delete(job) }
      }
      if (value.stream) return ndjson(run, abort)
      try {
        const { stats, cached, ...result } = await run()
        const status = ['timeout', 'model', 'credential', 'forbidden', 'quota', 'rate',
          'unsupported', 'upgrade', 'network'].includes(result.status) ? 503 : 200
        return response(status, value.scope ? { ...result, stats, cached } : result)
      } catch { return response(503, { status: 'storage' }) }
    },
  })
}
