// Run as a separate process with a matching DSH SDK. No live account or network.
import assert from 'node:assert/strict'
import { createRequire, registerHooks } from 'node:module'
import { pathToFileURL } from 'node:url'

const endpoint = 'https://api.deepseek.com'
const models = ['deepseek-flash', 'deepseek-v4-pro']
const draft = '说说哪里变了，写清楚对同事有啥影响。'
const rewrite = '说说哪里变了，写清楚对同事有什么影响。'
const edit = { intent: '说明变化', rewrite }
const prefix = '请帮我把会议纪'
const tail = { suffix: '要整理成表格。' }
const history = [{ role: 'user', text: '怎么写周报？' }, { role: 'assistant', text: '先概述进展，再写下一步计划。' }]

function messages(result, scenario) {
  const frames = []
  function add(type, props = {}) {
    frames.push('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...props }) + '\n\n')
  }
  add('message_start', { message: { id: 'example', type: 'message', role: 'assistant', model: current.model,
    content: [], stop_reason: null, usage: { input_tokens: 150, output_tokens: 0 } } })
  add('ping')
  let index = 0
  if (scenario === 'thinking') {
    add('content_block_start', { index, content_block: { type: 'thinking', thinking: '' } })
    add('content_block_delta', { index, delta: { type: 'thinking_delta', thinking: 'private detail' } })
    add('content_block_stop', { index })
    index++
  }
  add('content_block_start', { index, content_block: { type: 'text', text: '' } })
  let text = JSON.stringify(result)
  if (scenario === 'invalid') text = 'invalid'
  if (scenario === 'fenced') text = '```json\n' + text + '\n```'
  for (let i = 0; i < text.length; i += 4) {
    add('content_block_delta', { index, delta: { type: 'text_delta', text: text.slice(i, i + 4) } })
  }
  add('content_block_stop', { index })
  if (scenario !== 'cut') {
    add('message_delta', { delta: { stop_reason: scenario === 'limit' ? 'max_tokens' : 'end_turn' },
      usage: { input_tokens: 150, output_tokens: 30 } })
    add('message_stop')
  }
  const bytes = new TextEncoder().encode(frames.join(''))
  return new Response(new ReadableStream({ start(controller) {
    // Split UTF-8 characters and SSE records across reads.
    for (let i = 0; i < bytes.length; i += 119) controller.enqueue(bytes.slice(i, i + 119))
    controller.close()
  } }), { headers: { 'content-type': 'text/event-stream' } })
}

// Install the HTTP double before loading DSH. Record requests so a swallowed
// transport error cannot turn an unexpected route into a passing test.
const calls = []
let current
globalThis.fetch = async (url, init = {}) => {
  const destination = new URL(url.url ?? url)
  if (destination.href === endpoint + '/models') {
    return Response.json({ data: models.map(id => ({ id, object: 'model', name: id,
      api_capabilities: { anthropic_messages: {} }, input_modalities: ['text'], output_modalities: ['text'],
      context_window: 1048576, max_output_tokens: 65536 })) })
  }
  calls.push({ url: destination.href, init })
  const { scenario, result } = current
  if (scenario === 'network') throw new TypeError('private detail')
  if (typeof scenario === 'number') {
    return Response.json({ type: 'error', error: { type: 'api_error', message: 'private detail' } }, { status: scenario })
  }
  return messages(result, scenario)
}

const sdk = process.env.DSH_TEST_LLM_URL ?? import.meta.resolve('@deepseek-ai/dsh-llm')
const resolve = createRequire(new URL(sdk)).resolve
const load = name => import(pathToFileURL(resolve('@deepseek-ai/' + name)))
const { Context } = await load('cordis')
const { LlmRuntime } = await import(sdk)
const api = await load('dsh-llm-deepseek-api-key')
const account = await load('dsh-llm-deepseek-account')
const hook = registerHooks({ resolve(id, ctx, next) {
  return id === '@deepseek-ai/dsh-llm' ? { shortCircuit: true, url: sdk } : next(id, ctx)
} })
const { apply } = await import('../index.js')
hook.deregister()

const llm = new LlmRuntime(new Context())
const cleanup = []
const host = {
  llm, fiber: {}, on() {}, inject() {}, emit() {}, logger: { warn() {} },
  get(key) { if (key === 'launchEnvironment') return new Map() },
  effect(fn) { const close = fn(); if (typeof close === 'function') cleanup.push(close); return () => {} },
  deepseekAuth: {
    connect() { return () => {} },
    async authorize({ billing }) {
      if (current?.scenario !== 'missing') return { headers: { 'x-test-route': billing }, credentialHeaders: [] }
    },
  },
}
api.apply(host, { apiKeyEnv: { get: () => 'TEST_ONLY' } })
account.apply(host, {})
let preview
apply({ ...host, storageDomain: { async open(spec) {
  let value = spec.global.initial
  return { global: { get: () => value, set: async v => { value = structuredClone(v) } }, async close() {} }
} }, connection: { fetch: { register(route) { if (route.path.endsWith('/preview')) preview = route } } } })

let count = 0
async function run(provider, model, input, result, status, scenario = 'ok') {
  calls.length = 0
  current = { model, scenario, result }
  const request = new Request('http://localhost' + preview.path, { method: 'POST',
    headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...input, provider, model }) })
  const response = await preview.fetch(request)
  const raw = await response.text()
  const last = JSON.parse(raw.trim().split('\n').at(-1))
  const label = [provider, model, input.mode ?? 'rewrite', scenario].join(' / ')
  assert.doesNotMatch(raw, /private detail/)
  assert.equal(calls.length, scenario === 'missing' ? 0 : 1, label)
  if (calls.length) {
    const { url, init } = calls[0]
    const body = JSON.parse(init.body)
    const headers = new Headers(init.headers)
    assert.equal(url, endpoint + '/anthropic/v1/messages', label)
    assert.equal(init.method, 'POST')
    assert.equal(headers.get('x-test-route'), provider === 'deepseek-account' ? 'account' : 'api-key')
    assert.equal(headers.has('x-opencode-session'), false)
    assert.equal(body.model, model)
    assert.equal(body.stream, true)
    assert.equal(body.thinking.type, 'disabled')
    assert.ok(!body.tools?.length)
    assert.equal(body.messages.length, 1)
    const { content } = body.messages[0]
    const payload = JSON.parse(typeof content === 'string' ? content : content.map(x => x.text).join(''))
    const { stream, ...expected } = input
    assert.deepEqual(payload, expected)
  }
  if (input.stream) assert.equal(last.type, 'done')
  assert.equal(last.status, status, label)
  if (status === 'ready') assert.equal(last.rewrite, rewrite)
  else if (status === 'keep') assert.equal(last.suffix, result.suffix)
  else if (status === 'changed') {
    assert.equal(last.review.kind, 'assignment')
    assert.equal(last.review.repaired, '由张三负责设计，李四负责测试。')
    assert.equal(last.rewrite, undefined)
  } else assert.deepEqual(last, { status })
  count++
}

try {
  for (const provider of ['deepseek-account', 'deepseek-official']) {
    for (const model of models) {
      await run(provider, model, { draft }, edit, 'ready')
      await run(provider, model, { draft, selection: true, stream: true }, edit, 'ready')
      await run(provider, model, { draft: prefix, mode: 'complete', stream: true }, tail, 'keep')
      await run(provider, model, { draft: prefix, mode: 'both', stream: true }, { ...tail, rewrite: null }, 'keep')
      await run(provider, model, { draft: '', mode: 'next', history, stream: true }, { suffix: '能给个周报示例吗？' }, 'keep')
      await run(provider, model, { draft: '张三负责设计，李四负责测试。' },
        { intent: '写清分工', rewrite: '由张三负责测试，李四负责设计。' }, 'changed')
    }
    for (const [scenario, status] of [
      ['missing', 'credential'], [401, 'credential'], [402, 'quota'], [403, 'forbidden'], [429, 'rate'],
      [503, 'model'], ['thinking', 'ready'], ['fenced', 'ready'], ['cut', 'incomplete'],
      ['limit', 'incomplete'], ['invalid', 'invalid'], ['network', 'network'],
    ]) await run(provider, models[0], { draft }, edit, status, scenario)
  }
  console.log('DeepSeek 官方适配器离线检查通过 ' + count + ' 项。未发出网络请求。')
} finally {
  for (const close of cleanup.reverse()) await close()
}
