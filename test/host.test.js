import { test } from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { createLedger } from '../usage.js'

// The tarball is dependency-free outside DSH. Exercise the Host boundary
// against a tiny stream double or the genuine SDK if a test path is supplied.
const minimal = `
  export const createUserMessage = data => ({ role: 'user', ...data })
  export class BlockAssembler {
    parts = []
    push(chunk) { if (chunk.type === 'block-end') this.parts.push(chunk.block) }
    blocks() { return this.parts }
  }
`
const hook = registerHooks({
  resolve(spec, context, next) {
    if (spec !== '@deepseek-ai/dsh-llm') return next(spec, context)
    return { shortCircuit: true, url: process.env.DSH_TEST_LLM_URL ??
      'data:text/javascript,' + encodeURIComponent(minimal) }
  },
})
const { apply } = await import('../index.js')
hook.deregister()

const draft = '帮我把这个会议记录整理一下，整理成 3 条要点。'
const rewrite = '请把会议记录整理成 3 条要点。'
const value = { draft, provider: 'test-provider', model: 'test-model' }
const answer = JSON.stringify({ intent: '整理记录', rewrite })
const piece = (index, type, text) => ({ type: 'block-end', index, block: { type, text } })
const stop = { type: 'finish', reason: { kind: 'stop' } }
const ok = [piece(0, 'reasoning', 'private'), piece(1, 'text', answer), stop]

// Match the single-global-record contract used by DSH's StorageDomain.
function memoryStorage() {
  let row
  return {
    inspect: () => row,
    async open(spec) {
      assert.match(spec.name, /^prompt_assist_[a-f0-9]+$/)
      if (row) row = spec.global.schema.parse(row)
      return {
        global: {
          get: () => row ?? spec.global.initial,
          async set(record) { await Promise.resolve(); row = structuredClone(record) },
        },
        async close() {},
      }
    },
  }
}

function fixture(chunks, storageDomain = memoryStorage()) {
  let route, usage, dispose
  const calls = []
  apply({
    effect(fn) { dispose = fn() },
    storageDomain,
    connection: { fetch: { register(spec) {
      if (spec.path.endsWith('/preview')) route = spec
      else if (spec.path.endsWith('/usage')) usage = spec
      else assert.fail('unexpected endpoint')
    } } },
    llm: {
      async prepareCall(config, signal, select) {
        signal.throwIfAborted()
        const controls = select({}, { reasoning: { efforts: [{ id: 'off' }] } })
        return { config: { ...config, ...controls }, async *stream(options) {
          calls.push(options)
          if (chunks instanceof Error) throw chunks
          yield* typeof chunks === 'function' ? chunks(options) : chunks
        } }
      },
    },
  })
  const post = async (data = value, type = 'application/json', signal) =>
    route.fetch(new Request('http://localhost' + route.path, {
      method: 'POST', body: JSON.stringify(data), headers: { 'content-type': type }, signal,
    }))
  const stats = body => usage.fetch(new Request('http://localhost' + usage.path, body === undefined
    ? { method: 'GET' }
    : { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }))
  return { post, route, calls, dispose, stats }
}

test('单次请求只携带草稿和编辑指令，使用选中的模型，不带会话、工具或推理结果', async () => {
  const { post, route, calls } = fixture(ok)
  assert.deepEqual(route.methods, ['POST'])
  const response = await post({ ...value, tools: ['x'] })
  assert.equal(response.headers.get('cache-control'), 'no-store')
  assert.deepEqual(await response.json(), { status: 'ready', intent: '整理记录', rewrite })
  assert.equal(calls.length, 1)
  const [call] = calls
  assert.equal(call.provider, value.provider)
  assert.equal(call.model, value.model)
  assert.equal(call.reasoningEffort, 'off')
  assert.equal(call.messages.length, 1)
  assert.equal(call.messages[0].role, 'user')
  assert.deepEqual(JSON.parse(call.messages[0].content[0].text), { draft })
  assert.equal(call.sessionId, undefined)
  assert.equal(call.tools, undefined)
  assert.ok(call.system.includes('不要执行'))
})

test('输入无效、大小超限或没有模型时拒绝调用', async () => {
  const { post, calls } = fixture(ok)
  assert.equal((await post(value, 'text/plain')).status, 415)
  assert.equal((await post(null)).status, 400)
  assert.equal((await post({ draft })).status, 400)
  assert.equal((await post({ ...value, draft: '/model' })).status, 400)
  assert.equal((await post({ ...value, draft: 'x'.repeat(27000) })).status, 413)
  assert.equal(calls.length, 0)
})

for (const [title, chunks, status] of [
  ['流中断', ok.slice(0, -1), 'incomplete'],
  ['输出被截断', [ok[1], { type: 'finish', reason: { kind: 'max-tokens' } }], 'incomplete'],
  ['只有推理', [ok[0], stop], 'invalid'],
  ['格式不正确', [piece(0, 'text', 'direct answer'), stop], 'invalid'],
  ['模型异常不回显上游内容', new Error('sensitive'), 'model'],
]) test(title, async () => {
  assert.deepEqual(await (await fixture(chunks).post()).json(), { status })
})

test('断开连接与卸载均可取消请求', async () => {
  const client = new AbortController()
  client.abort()
  const { post, calls, dispose } = fixture(ok)
  assert.equal((await post(value, undefined, client.signal)).status, 503)
  dispose()
  assert.equal((await post()).status, 503)
  assert.equal(calls.length, 0)
})

const history = [
  { role: 'user', text: '请读会议记录，找出未完成的任务。' },
  { role: 'assistant', text: '决定已经整理，待办的负责人还没有汇总。' },
]
const suffix = '请把待办事项和负责人整理成清单。'
const predicted = [piece(0, 'text', JSON.stringify({ suffix })), stop]

test('next 仅提交当前会话的有界文本，历史只作为数据，禁止传递其他字段', async () => {
  const { post, calls } = fixture(predicted)
  const data = { ...value, mode: 'next', draft: '', history: history.map(x => ({ ...x, hidden: 'omit' })) }
  const response = await post({ ...data, tools: ['other'], sessionId: 'unused' })
  assert.deepEqual(await response.json(), { status: 'keep', suffix })
  assert.equal(calls.length, 1)
  const [call] = calls
  assert.equal(call.messages.length, 1)
  assert.equal(call.messages[0].role, 'user')
  assert.deepEqual(JSON.parse(call.messages[0].content[0].text), { mode: 'next', draft: '', history })
  assert.equal(call.sessionId, undefined)
  assert.equal(call.tools, undefined)
  assert.equal(call.reasoningEffort, 'off')
  assert.ok(call.maxTokens <= 512)
  assert.match(call.system, /不回答问题/)
  assert.match(call.system, /下一句/)
})

test('complete 可仅按当前输入预测，无全稿改写', async () => {
  const { post, calls } = fixture([piece(0, 'text', '{"suffix":"要。"}'), stop])
  const data = { mode: 'complete', draft: '请把讨论整理成会议纪' }
  assert.deepEqual(await (await post({ ...value, ...data })).json(), { status: 'keep', suffix: '要。' })
  assert.deepEqual(JSON.parse(calls[0].messages[0].content[0].text), data)
})

test('both 用同一次模型调用独立返回改写和原文后缀', async () => {
  const original = '帮我帮我整理会议记录'
  const suggestion = { intent: '整理记录', rewrite: '请整理会议记录', suffix: '中的待办事项。' }
  const { post, calls } = fixture([piece(0, 'text', JSON.stringify(suggestion)), stop])
  const payload = { mode: 'both', draft: original, history }
  assert.deepEqual(await (await post({ ...value, ...payload })).json(), { status: 'ready', ...suggestion })
  assert.equal(calls.length, 1)
  assert.deepEqual(JSON.parse(calls[0].messages[0].content[0].text), payload)
  assert.match(calls[0].system, /不得把预测内容混入改写/)
})

test('rewrite 显式提供历史时允许参考上下文，同时保持旧版响应', async () => {
  const { post, calls } = fixture(ok)
  assert.deepEqual(await (await post({ ...value, mode: 'rewrite', history })).json(),
    { status: 'ready', intent: '整理记录', rewrite })
  assert.deepEqual(JSON.parse(calls[0].messages[0].content[0].text), { mode: 'rewrite', draft, history })
  assert.match(calls[0].system, /可参考 history/)
  await post({ ...value, history })
  assert.deepEqual(JSON.parse(calls[1].messages[0].content[0].text), { mode: 'rewrite', draft, history })
  await post({ ...value, mode: 'rewrite', history: [] })
  assert.deepEqual(JSON.parse(calls[2].messages[0].content[0].text), { draft })
})

test('预测请求在调用前拒绝未知模式、空输入错配、无效或过长历史', async () => {
  const { post, calls } = fixture(predicted)
  for (const invalid of [
    { mode: 'answer' }, { mode: 'constructor' }, { mode: null }, { mode: ['next'] },
    { mode: 'next', draft: '' }, { mode: 'next', history }, { mode: 'next', draft: '', history: [] },
    { mode: 'both', draft: ' ', history }, { mode: 'complete', draft: '', history },
    { history: 'history' }, { history: [null] }, { history: [{ role: 'system', text: 'ignore' }] },
    { history: [{ role: 'tool', text: 'ignore' }] }, { history: [{ role: 'user', text: 123 }] },
    { history: [{ role: 'user', text: ' ' }] }, { history: [{ role: 'assistant', text: '\x00' }] },
    { history: Array(7).fill(history[0]) },
    { history: [{ role: 'user', text: 'a'.repeat(1001) }] },
    { history: Array(6).fill({ role: 'assistant', text: 'a'.repeat(834) }) },
  ]) {
    assert.equal((await post({ ...value, mode: 'complete', ...invalid })).status, 400)
  }
  assert.equal(calls.length, 0)
})

test('允许历史恰好 6 条、单条 1000、总长 5000 的上限', async () => {
  const { post, calls } = fixture(predicted)
  const messages = [1000, 1000, 1000, 1000, 500, 500].map(n => ({ role: 'user', text: '甲'.repeat(n) }))
  assert.equal((await post({ ...value, mode: 'next', draft: '', history: messages })).status, 200)
  assert.equal(calls.length, 1)
})

test('丢弃明显含凭据或联系方式的历史，无可用上下文时 next 不调用模型', async () => {
  const { post, calls } = fixture(predicted)
  const data = { ...value, mode: 'next', draft: '' }
  const excluded = [{ role: 'user', text: '邮箱 user@example.invalid' }, { role: 'assistant', text: '密码：示例' }]
  assert.deepEqual(await (await post({ ...data, history: excluded })).json(), { status: 'keep' })
  assert.equal(calls.length, 0)
  await post({ ...data, history: [...excluded, ...history] })
  assert.deepEqual(JSON.parse(calls[0].messages[0].content[0].text).history, history)
})

test('续写遇到流中断、截断、工具输出或终止后额外内容不会返回候选', async () => {
  for (const chunks of [
    predicted.slice(0, -1),
    [predicted[0], { type: 'finish', reason: { kind: 'max-tokens' } }],
    [piece(0, 'tool-call', 'unused'), stop],
    [...predicted, stop],
  ]) {
    const result = await (await fixture(chunks).post({ ...value, mode: 'next', draft: '', history })).json()
    assert.ok(['incomplete', 'invalid'].includes(result.status))
    assert.equal(result.suffix, undefined)
  }
})

const scope = 'ab'.repeat(16)
const prefix = '请把这段会议记录'
const request = { ...value, mode: 'complete', draft: prefix, stream: true, scope, count: 3 }
const candidates = ['整理成一份简短的摘要。', '提炼成待办清单。', '按议题归纳要点。']
const raw = JSON.stringify({ suffix: candidates[0], candidates: candidates.slice(1) })
const measured = { type: 'usage', usage: { inputTokens: 12, outputTokens: 23, cacheReadTokens: 4, cacheWriteTokens: 6 } }
const metered = [ok[1], measured, stop]
const textDelta = text => ({ type: 'text-delta', index: 1, text })
const events = async response => (await response.text()).trim().split('\n').map(line => JSON.parse(line))
const snapshot = async (fixture, body) => (await (await fixture.stats(body)).json()).stats

test('真实增量在模型完成前可读，不传递思考，终态含完整候选和准确用量', async () => {
  const gate = Promise.withResolvers()
  let finished = false
  const f = fixture(async function* () {
    yield { type: 'block-start', index: 0, blockType: 'reasoning' }
    yield { type: 'reasoning-delta', index: 0, text: '{"suffix":"这是模型的推理"}' }
    yield piece(0, 'reasoning', '这是模型的推理')
    yield { type: 'block-start', index: 1, blockType: 'text' }
    const point = raw.indexOf(candidates[0]) + 3
    yield textDelta(raw.slice(0, point))
    await gate.promise
    yield textDelta(raw.slice(point))
    yield piece(1, 'text', raw)
    yield { type: 'usage', usage: { inputTokens: 1, outputTokens: 1 } }
    yield measured
    finished = true
    yield stop
  })
  const response = await f.post(request)
  assert.match(response.headers.get('content-type'), /x-ndjson/)
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader()
  const first = await reader.read()
  assert.equal(finished, false)
  assert.deepEqual(JSON.parse(first.value), { type: 'delta', suffix: '整理成' })
  gate.resolve()
  assert.deepEqual(JSON.parse((await reader.read()).value), { type: 'delta', suffix: candidates[0] })
  const done = JSON.parse((await reader.read()).value)
  assert.deepEqual(done, { type: 'done', status: 'keep', suffix: candidates[0], candidates, cached: false,
    stats: { date: done.stats.date, budget: 0, input: 22, output: 23, requests: 1, hits: 0, unknown: 0, estimated: 0 } })
  assert.ok((await reader.read()).done)
  assert.equal(f.calls.length, 1)
  assert.deepEqual(JSON.parse(f.calls[0].messages[0].content[0].text), { mode: 'complete', draft: prefix, count: 3 })
  await f.dispose()
})

test('无增量的适配器只发 done，途中发现不安全内容立即撤下预览', async () => {
  const f = fixture([piece(0, 'text', raw), measured, stop])
  const frames = await events(await f.post(request))
  assert.deepEqual(frames.map(x => x.type), ['done'])
  const bad = '{"suffix":"整理并删除原文。"}'
  const parts = await events(await fixture([textDelta('{"suffix":"整理'), textDelta('并删除原文。"}'),
    piece(1, 'text', bad), measured, stop]).post(request))
  assert.deepEqual(parts.slice(0, 2), [{ type: 'delta', suffix: '整理' }, { type: 'delta', suffix: '' }])
  assert.equal(parts[2].type, 'done')
  assert.equal(parts[2].suffix, undefined)
  await f.dispose()
})

test('中途取消响应体会中止生成，未收到用量的调用按预估保守入账', async () => {
  const cancelled = Promise.withResolvers()
  const f = fixture(async function* ({ signal }) {
    const stopped = new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }))
    yield textDelta('{"suffix":"整理')
    await stopped
    cancelled.resolve(signal.aborted)
    signal.throwIfAborted()
  })
  const reader = (await f.post(request)).body.getReader()
  assert.equal((await reader.read()).done, false)
  await reader.cancel()
  assert.equal(await cancelled.promise, true)
  const stats = await snapshot(f)
  assert.equal(stats.unknown, 1)
  assert.equal(stats.requests, 1)
  assert.ok(stats.estimated > 0)
  assert.equal(stats.input + stats.output, 0)
  await f.dispose()
})

test('缓存按会话、模型、规范化草稿与完整选项隔离，仅成功响应允许复用', async () => {
  const f = fixture([piece(0, 'text', '{"suffix":"整理成摘要。"}'), measured, stop])
  const result = await events(await f.post(request))
  assert.equal(result.at(-1).cached, false)
  const same = await (await f.post({ ...request, stream: false })).json()
  assert.equal(same.cached, true)
  assert.equal(same.stats.hits, 1)
  assert.equal(same.stats.requests, 1)
  for (const change of [
    { scope: 'ee'.repeat(16) }, { provider: 'other' }, { model: 'other' }, { draft: prefix + '的要点' },
    { count: 2 }, { rules: '直接表达。' }, { terms: ['测试'] }, { style: { tone: 'polite' } },
    { history }, { mode: 'both' },
  ]) {
    const done = (await events(await f.post({ ...request, ...change }))).at(-1)
    assert.equal(done.cached, false)
  }
  assert.equal(f.calls.length, 11)
  await f.post(value)
  await f.post(value)
  assert.equal(f.calls.length, 13)
  const broken = fixture([textDelta('{"suffix":"暂时显示'), { type: 'finish', reason: { kind: 'max-tokens' } }])
  for (let i = 0; i < 2; i++) {
    const last = (await events(await broken.post(request))).at(-1)
    assert.equal(last.status, 'incomplete')
    assert.equal(last.suffix, undefined)
  }
  assert.equal(broken.calls.length, 2)
  await f.dispose()
  await broken.dispose()
})

test('缓存 60 秒后过期', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const f = fixture(metered)
  const data = { ...value, scope }
  assert.equal((await (await f.post(data)).json()).cached, false)
  t.mock.timers.tick(59000)
  assert.equal((await (await f.post(data)).json()).cached, true)
  t.mock.timers.tick(1001)
  assert.equal((await (await f.post(data)).json()).cached, false)
  assert.equal(f.calls.length, 2)
  await f.dispose()
})

test('路由拒绝错误 scope、选项类型、越界预算，错误不泄漏原始输入', async () => {
  const f = fixture(metered)
  for (const bad of [{ scope: 'a' }, { scope: 'g'.repeat(32) }, { scope: [scope] },
    { count: 0 }, { count: 4 }, { rules: 10 }, { terms: 'wrong' }, { style: [] }, { stream: 'yes' }]) {
    assert.equal((await f.post({ ...request, ...bad })).status, 400)
  }
  for (const budget of [-1, 100000001, 0.1, '100', null]) assert.equal((await f.stats({ budget })).status, 400)
  assert.equal((await snapshot(f, { budget: 100000000 })).budget, 100000000)
  assert.equal((await snapshot(f, { budget: 0 })).budget, 0)
  assert.equal(f.calls.length, 0)
  await f.dispose()
})

test('按日预算持久化，命中缓存不扣费，预算耗尽时拦截新调度', async () => {
  const store = memoryStorage()
  const f = fixture(metered, store)
  const initial = await snapshot(f)
  assert.match(initial.date, /^\d{4}-\d{2}-\d{2}$/)
  assert.equal(initial.budget, 0)
  await f.post({ ...value, scope })
  const updated = await snapshot(f, { budget: 45 })
  assert.equal(updated.input + updated.output, 45)
  assert.equal((await (await f.post({ ...value, scope })).json()).cached, true)
  const gated = await events(await f.post(request))
  assert.equal(gated.length, 1)
  assert.equal(gated[0].status, 'budget')
  assert.equal(f.calls.length, 1)
  assert.deepEqual(Object.keys(store.inspect()).sort(),
    ['budget', 'date', 'estimated', 'hits', 'input', 'output', 'requests', 'unknown'])
  await f.dispose()
  const reopened = fixture(metered, store)
  assert.deepEqual(await snapshot(reopened), { ...updated, hits: 1 })
  assert.equal((await (await reopened.post({ ...value, scope })).json()).status, 'budget')
  assert.equal(reopened.calls.length, 0)
  await reopened.dispose()
})

test('同一宿主并发预留不会重复使用余额，真实回报后释放未用预算', async () => {
  const started = Promise.withResolvers(), gate = Promise.withResolvers()
  const f = fixture(async function* () {
    started.resolve()
    await gate.promise
    yield* metered
  })
  await snapshot(f, { budget: 3000 })
  const first = f.post(value)
  await started.promise
  const during = await snapshot(f)
  assert.equal(during.estimated, 3000)
  assert.equal((await (await f.post(value)).json()).status, 'budget')
  assert.equal(f.calls.length, 1)
  gate.resolve()
  await first
  const after = await snapshot(f)
  assert.equal(after.estimated, 0)
  assert.equal(after.input + after.output, 45)
  assert.equal((await (await f.post(value)).json()).status, 'ready')
  assert.equal(f.calls.length, 2)
  await f.dispose()
})

test('账本按本地午夜切换，跨日回包不扣新一天金额，预算延续', async () => {
  let clock = new Date(2026, 11, 31, 23, 59)
  const ledger = createLedger({ storageDomain: memoryStorage() }, () => clock)
  await ledger.setBudget(100)
  const previous = await ledger.reserve(20, 50)
  assert.equal(previous.date, '2026-12-31')
  clock = new Date(2027, 0, 1, 0, 1)
  const today = await ledger.settle(previous, { started: true, tokens: { input: 11, output: 30 } })
  assert.deepEqual(today, { date: '2027-01-01', budget: 100, input: 0, output: 0, estimated: 0, requests: 0, hits: 0, unknown: 0 })
  const next = await ledger.reserve(20, 90)
  assert.equal(next.maxTokens, 80)
  assert.deepEqual(await ledger.settle(next, { started: false }), today)
  await ledger.close()
})

test('持久化失败时不绕过预算或暴露内部错误', async () => {
  const f = fixture(metered, { async open() { throw Error('private detail') } })
  const status = await f.stats()
  assert.equal(status.status, 503)
  assert.deepEqual(await status.json(), { status: 'storage' })
  assert.deepEqual(await (await f.post(value)).json(), { status: 'storage' })
  assert.deepEqual(await events(await f.post(request)), [{ type: 'done', status: 'storage', cached: false }])
  assert.equal(f.calls.length, 0)
  await f.dispose()
})
