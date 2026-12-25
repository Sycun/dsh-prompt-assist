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
const rewrite = '【任务目标】\n提炼会议记录的核心内容。\n\n【处理方法】\n归纳讨论主题，区分结论与待确认事项。\n\n【交付要求】\n整理成 3 条要点。'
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

function fixture(chunks, storageDomain = memoryStorage(), services = {}) {
  let route, usage, memory, dispose
  const calls = []
  const handlers = new Map()
  apply({
    on(name, handler) { handlers.set(name, handler) },
    get(name) { return services[name] },
    effect(fn) { dispose = fn() },
    storageDomain,
    connection: { fetch: { register(spec) {
      if (spec.path.endsWith('/preview')) route = spec
      else if (spec.path.endsWith('/usage')) usage = spec
      else if (spec.path === '/api/dsh-prompt-assist/memory') memory = spec
      else assert.fail('unexpected endpoint')
    } } },
    llm: {
      async prepareCall(config, signal, select) {
        signal.throwIfAborted()
        if (services.prepareError) throw services.prepareError
        const controls = select({ maxTokens: config.maxTokens }, services.modelInfo ?? { reasoning: { efforts: [{ id: 'off' }] } })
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
  const memoryRequest = data => memory.fetch(new Request('http://localhost' + memory.path, {
    method: 'POST', body: JSON.stringify(data), headers: { 'content-type': 'application/json' },
  }))
  return { post, route, calls, dispose, stats, memory, memoryRequest, emit: name => handlers.get(name)?.() }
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

test('选区和同文整稿隔离缓存，模型实际收到的只有片段，越界请求不触发调用', async () => {
  const fragment = '说说哪里变了。'
  const edit = { intent: '说明变化', rewrite: '概括主要变化。', detail: '把相近的变化放在一起说明。' }
  const { post, calls, dispose } = fixture([piece(0, 'text', JSON.stringify(edit)), stop])
  const request = { ...value, draft: fragment, scope: 'a'.repeat(32) }
  const selected = { ...request, selection: true }
  for (const extra of [
    { history: [] }, { history: [{ role: 'user', text: '其他文字' }] }, { memory: { user: true } },
    { memories: [{ scope: 'project', text: '风格' }] }, { mode: 'both' }, { count: 3 },
  ]) assert.equal((await post({ ...selected, ...extra })).status, 400)
  assert.equal(calls.length, 0)
  const full = await (await post(request)).json()
  assert.equal(full.expanded, undefined)
  const part = await (await post({ ...selected, prefix: '不应传递', context: '不应传递', end: 5 })).json()
  assert.equal(part.cached, false)
  assert.equal(part.expanded, fragment + edit.detail)
  assert.equal((await (await post(selected)).json()).cached, true)
  assert.equal(calls.length, 2)
  assert.deepEqual(JSON.parse(calls[1].messages[0].content[0].text), { draft: fragment, selection: true })
  assert.notEqual(calls[0].system, calls[1].system)
  assert.match(calls[1].system, /选区/)
  await dispose()
})

test('本地提取数量核对信息，不回传被拒绝的候选，也不额外调用模型', async () => {
  const candidate = { intent: '修改数量', rewrite: '请列一份交接清单：周五前交 4 项，再补充说明。' }
  const f = fixture([piece(0, 'text', JSON.stringify(candidate)), stop])
  const request = { ...value, draft: '请列个交接清单，周五前交 3 项。', scope: 'a'.repeat(32) }
  const result = await (await f.post(request)).json()
  assert.equal(result.cached, false)
  assert.equal(result.status, 'changed')
  assert.deepEqual(result.review, { kind: 'quantity', counts: { before: '3项', after: '4项' } })
  assert.equal(result.rewrite, undefined)
  assert.ok(!JSON.stringify(result).includes('再补充说明'))
  assert.equal(f.calls.length, 1)
  await f.dispose()
})

test('分配范围改变时整稿、选区、流式和自动请求都不回传改写或写入缓存', async () => {
  const source = '张三负责设计，李四负责测试，周五前交 3 项。'
  const candidate = { intent: '安排交接', rewrite: source.replace('前交', '前各交'), detail: '按职责分行展示。' }
  const f = fixture([piece(0, 'text', JSON.stringify(candidate)), stop])
  const request = { ...value, draft: source, scope: 'a'.repeat(32) }
  const variants = [{}, { stream: true }, { selection: true }, { selection: true, stream: true }, { mode: 'both' }]
  for (const options of variants) {
    const raw = await (await f.post({ ...request, ...options })).text()
    assert.doesNotMatch(raw, /各交|按职责|恢复原分工/)
    const result = JSON.parse(raw.trim())
    assert.equal(result.cached, false)
    assert.equal(result.status, 'changed')
    assert.deepEqual(result.review, { kind: 'quantity', changes: [{ key: '分配范围', before: '3项', after: '各3项' }] })
  }
  assert.equal(f.calls.length, variants.length)
  await f.dispose()
})

test('服务端生成分工差异和修复稿，拒收模型伪造的检查信息，不产生额外调用', async () => {
  const original = '张三负责设计，李四负责测试。'
  const changed = { intent: '整理分工', rewrite: '请按分工，张三负责测试，李四负责设计。' }
  const chunks = extra => [piece(0, 'text', JSON.stringify({ ...changed, ...extra })), stop]
  const f = fixture(chunks())
  const data = await (await f.post({ ...value, draft: original, selection: true })).json()
  assert.equal(data.status, 'changed')
  assert.equal(data.review.kind, 'assignment')
  assert.equal(data.review.repaired, '请按分工，' + original)
  assert.equal(data.rewrite, undefined)
  assert.equal(f.calls.length, 1)
  const bad = fixture(chunks({ review: { kind: 'assignment', repaired: '直接提交' } }))
  const rejected = await (await bad.post({ ...value, draft: original })).json()
  assert.deepEqual(rejected, { status: 'invalid' })
})

test('本地或云端凭据缺失时只提示当前渠道，不泄露报错，不重试其他模型', async () => {
  for (const failure of [
    { code: 'PI_AI_ERROR', message: 'No API key for provider: private-provider' },
    { code: 'MISSING_CREDENTIAL', message: 'private detail' },
    { code: 'INVALID_CREDENTIAL', message: 'private detail' },
    { status: 401, message: 'private detail' },
  ]) {
    const f = fixture([{ type: 'finish', reason: { kind: 'error', failure } }])
    const response = await f.post()
    assert.equal(response.status, 503)
    assert.deepEqual(await response.json(), { status: 'credential' })
    assert.equal(f.calls.length, 1)
    await f.dispose()
  }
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
  assert.doesNotMatch(call.system, /\brewrite\b/)
})

test('complete 可仅按当前输入预测，无全稿改写', async () => {
  const { post, calls } = fixture([piece(0, 'text', '{"suffix":"要。"}'), stop])
  const data = { mode: 'complete', draft: '请把讨论整理成会议纪' }
  assert.deepEqual(await (await post({ ...value, ...data })).json(), { status: 'keep', suffix: '要。' })
  assert.deepEqual(JSON.parse(calls[0].messages[0].content[0].text), data)
  assert.doesNotMatch(calls[0].system, /\brewrite\b/)
})

test('both 用同一次模型调用独立返回改写和原文后缀', async () => {
  const original = '帮我帮我整理会议记录'
  const suggestion = { intent: '整理记录', rewrite: rewrite.replace('3 条要点', '简明的要点'), suffix: '中的待办事项。' }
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
  assert.match(calls[0].system, /history/)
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

test('DeepSeek 账号与 API 的 Flash、Pro 均保留当前路由，改写和联想不需要 OpenCode 会话头', async () => {
  const tail = '整理成清单。'
  const continuation = [piece(0, 'text', JSON.stringify({ suffix: tail })), stop]
  for (const provider of ['deepseek-account', 'deepseek-official']) {
    const f = fixture(function* (call) {
      const input = JSON.parse(call.messages[0].content[0].text)
      if (input.selection) assert.deepEqual(input, { draft, selection: true })
      yield* (input.mode === 'next' ? predicted : input.mode ? continuation : ok)
    })
    for (const model of ['deepseek-flash', 'deepseek-v4-pro']) {
      for (const input of [{ draft }, { draft, selection: true }, { mode: 'next', draft: '', history },
        { mode: 'complete', draft: prefix }, { mode: 'both', draft: prefix }]) {
        const response = await f.post({ ...input, provider, model, stream: true, scope })
        const result = (await events(response)).at(-1)
        assert.equal(result.type, 'done')
        if (input.mode) assert.equal(result.suffix, input.mode === 'next' ? suffix : tail)
        else assert.equal(result.rewrite, rewrite)
        const call = f.calls.at(-1)
        assert.equal(call.provider, provider)
        assert.equal(call.model, model)
        assert.equal(call.reasoningEffort, 'off')
        assert.equal(call.sessionId, undefined)
        assert.equal(call.tools, undefined)
      }
    }
    assert.equal(f.calls.length, 10)
    await f.dispose()
  }
})

test('DeepSeek 官方两条渠道的错误按 DSH 类型区分，非流式与流式均不回传上游详情', async () => {
  for (const [code, status, http] of [
    ['ACCOUNT_SIGN_IN_REQUIRED', 'credential'], ['ACCOUNT_TOKEN_INVALID', 'credential'],
    ['AUTH', 'credential', 401], ['AUTH', 'forbidden', 403], ['AUTH', 'credential'],
    ['ACCOUNT_QUOTA', 'quota'], ['QUOTA', 'quota', 402], ['RATE_LIMIT', 'rate', 429],
    ['MODEL_UNSUPPORTED', 'unsupported'], ['CLIENT_UPGRADE_REQUIRED', 'upgrade'],
    ['TIMEOUT', 'timeout'], ['TRANSPORT', 'network'], ['STREAM_CLOSED', 'incomplete'],
    ['MESSAGES_IDLE', 'timeout'], ['SERVER', 'model', 503], ['QUOTA', 'quota', 429],
  ]) {
    const failure = { code, status: http, message: 'private detail' }
    const f = fixture([{ type: 'finish', reason: { kind: 'error', failure } }])
    const provider = code.startsWith('ACCOUNT_') ? 'deepseek-account' : 'deepseek-official'
    const data = { draft, model: 'deepseek-flash', provider }
    const reply = await f.post(data)
    assert.equal(reply.status, status === 'incomplete' ? 200 : 503, code)
    assert.deepEqual(await reply.json(), { status }, code)
    const stream = await events(await f.post({ ...data, stream: true }))
    assert.equal(stream.at(-1).status, status, code)
    assert.doesNotMatch(JSON.stringify(stream), /private detail/)
    assert.deepEqual(f.calls.map(c => c.provider), [provider, provider])
    await f.dispose()
  }
})

test('模型目录准备失败时也读取 DSH 的嵌套错误，不发起推理', async () => {
  for (const [failure, status] of [
    [{ code: 'AUTH', status: 403 }, 'forbidden'],
    [{ code: 'UNKNOWN_MODEL' }, 'unsupported'],
    [{ code: 'MODEL_LISTING_TIMEOUT' }, 'timeout'],
    [{ code: 'ACCOUNT_SIGN_IN_REQUIRED' }, 'credential'],
  ]) {
    const prepareError = Object.assign(new Error('private detail'), { failure })
    const f = fixture([], memoryStorage(), { prepareError })
    const reply = await f.post({ draft, provider: 'deepseek-account', model: 'deepseek-flash' })
    assert.equal(reply.status, 503)
    assert.deepEqual(await reply.json(), { status })
    assert.equal(f.calls.length, 0)
    await f.dispose()
  }
})

const go = { provider: 'opencode-go', model: 'deepseek-v4.1-flash' }

test('OpenCode Go 改写、续写和空框联想共用输入框的路由标识，不向模型传入会话标识', async () => {
  const f = fixture(function* (call) {
    if (!call.sessionId) {
      yield { type: 'finish', reason: { kind: 'error',
        failure: { code: 'INVALID_REQUEST', status: 400, message: 'MissingSessionID' } } }
      return
    }
    yield* (JSON.parse(call.messages[0].content[0].text).mode ? predicted : ok)
  })
  const base = { ...go, scope, sessionId: 'private-session' }
  const next = { ...base, draft: '', mode: 'next', history }
  assert.equal((await (await f.post(next)).json()).suffix, suffix)
  assert.equal((await (await f.post({ ...base, draft })).json()).status, 'ready')
  await events(await f.post({ ...request, ...base }))
  await events(await f.post({ ...request, ...base, mode: 'both' }))
  await f.post({ ...next, scope: 'cd'.repeat(16) })
  assert.equal(f.calls.length, 5)
  const id = f.calls[0].sessionId
  assert.ok(typeof id === 'string' && id.length > 0)
  assert.ok(!id.includes(scope) && !id.includes(base.sessionId))
  for (const call of f.calls.slice(0, 4)) {
    assert.equal(call.sessionId, id)
    const text = JSON.stringify([call.system, call.messages])
    for (const hidden of [id, scope, base.sessionId]) assert.ok(!text.includes(hidden))
  }
  assert.ok(f.calls[4].sessionId)
  assert.notEqual(f.calls[4].sessionId, id)
  await f.dispose()
})

test('OpenCode Go 旧客户端无 scope 时逐次隔离，其他供应商仍不带会话标识', async () => {
  const f = fixture(ok)
  const legacy = { ...go, model: 'deepseek-v4-pro', draft }
  await f.post(legacy)
  await f.post(legacy)
  await f.post({ ...legacy, provider: 'deepseek', scope })
  assert.ok(f.calls[0].sessionId && f.calls[1].sessionId)
  assert.notEqual(f.calls[0].sessionId, f.calls[1].sessionId)
  assert.equal(f.calls[2].sessionId, undefined)
  await f.dispose()
})

test('同名模型按渠道独立准备，OpenCode 两条路由各有匿名标识，官方和本地不带标识', async () => {
  const f = fixture(ok)
  for (const provider of ['opencode', 'opencode-go', 'deepseek-account', 'deepseek-official', 'local']) {
    const data = { provider, model: go.model, scope, draft }
    assert.equal((await (await f.post(data)).json()).cached, false)
    assert.equal(f.calls.at(-1).provider, provider)
    assert.equal(f.calls.at(-1).model, go.model)
  }
  const ids = f.calls.map(c => c.sessionId)
  assert.ok(ids[0] && ids[1] && ids[0] !== ids[1])
  assert.deepEqual(ids.slice(2), [undefined, undefined, undefined])
  await f.dispose()
})

test('本地模型不支持推理时不强加参数，输出受模型自身限额和插件预算双重约束', async () => {
  for (const [cap, limit] of [[1024, 1024], [8192, 4608]]) {
    const f = fixture(ok, undefined, { modelInfo: { defaultMaxTokens: cap } })
    await f.post({ ...value, provider: 'local' })
    assert.equal(f.calls[0].maxTokens, limit)
    assert.equal(f.calls[0].reasoningEffort, undefined)
    await f.dispose()
  }
})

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

test('同一模型换账号、密钥或配置立即失效，即使客户端尚未刷新目录', async () => {
  const f = fixture(metered)
  const data = { ...value, scope }
  await f.post(data)
  for (const event of ['credentials/reference-updated', 'credentials/record-updated',
    'settings/document-updated', 'llm/adapters-updated', 'llm/models-updated']) {
    assert.equal((await (await f.post(data)).json()).cached, true)
    f.emit(event)
    assert.equal((await (await f.post(data)).json()).cached, false, event)
  }
  assert.equal(f.calls.length, 6)
  await f.dispose()
})

test('换密钥后晚到的旧请求不能重新填入缓存', async () => {
  const gate = Promise.withResolvers()
  const started = Promise.withResolvers()
  const f = fixture(async function* () {
    started.resolve()
    await gate.promise
    yield* metered
  })
  const data = { ...value, scope }
  const old = f.post(data)
  await started.promise
  f.emit('credentials/reference-updated')
  gate.resolve()
  await old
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

// A source supplied by a different plugin. No live profile or memory files.
const memoryRequest = { sessionId: 's', source: 'demo', user: true, project: true }
const enriched = { ...value, memory: memoryRequest, scope: 'a'.repeat(32) }
const userRow = { scope: 'user', type: 'user', text: '用户偏好简洁的中文表达。' }
const projectRow = { scope: 'project', cwd: '/demo', type: 'project', text: '会议记录的项目名为云雀计划。' }
const userSummary = { scope: 'user', text: userRow.text }
const projectSummary = { scope: 'project', text: projectRow.text }
const fakeMemories = [{ scope: 'project', text: '来自浏览器的伪造项目摘要。' }]
const sessionService = { get: id => id === 's' ? { header: { cwd: '/demo' } } : undefined }
const modelData = call => JSON.parse(call.messages[0].content[0].text)

function withMemory({ mode = 'default', userEnabled = true, rows = [userRow, projectRow], overrides = {}, chunks = metered } = {}) {
  const lookups = [], reads = []
  const source = {
    id: 'demo', label: 'Demo',
    async access(req) { lookups.push(req); return { mode, userEnabled } },
    // Return all fixture rows to ensure the host applies its own scope limits.
    async list(req) { reads.push(req); return rows },
    ...overrides,
  }
  return { ...fixture(chunks, memoryStorage(), { sessions: sessionService, promptAssistMemory: source }), lookups, reads }
}

test('记忆状态探测仅回传能力和条数，不公开摘要或路径，不消耗模型预算', async () => {
  const f = withMemory()
  assert.deepEqual(f.memory.methods, ['POST'])
  const response = await f.memoryRequest({ ...memoryRequest, action: 'status' })
  assert.equal(response.headers.get('cache-control'), 'no-store')
  assert.equal(response.status, 200)
  const data = await response.json()
  assert.equal(data.status, 'ok')
  assert.equal(data.mode, 'default')
  assert.equal(data.source, 'demo')
  assert.equal(data.label, 'Demo')
  assert.equal(data.userEnabled, true)
  assert.equal(data.writable, false)
  assert.deepEqual(data.counts, { user: 1, project: 1 })
  for (const text of ['/demo', userRow.text, projectRow.text]) assert.ok(!JSON.stringify(data).includes(text))
  assert.equal(f.calls.length, 0)
  assert.equal((await snapshot(f)).requests, 0)
  await f.dispose()
})

test('更换记忆来源后旧授权不会在预览或同步时触及新来源，打开设置只探测能力', async () => {
  const f = withMemory()
  const old = { ...memoryRequest, source: 'previous-provider' }
  const result = await (await f.post({ ...enriched, memory: old })).json()
  assert.equal(result.status, 'ready')
  assert.equal(modelData(f.calls[0]).memories, undefined)
  await f.memoryRequest({ ...old, action: 'preview', sync: true, style: { tone: 'direct' } })
  assert.equal(f.lookups.length, 0)
  const info = await (await f.memoryRequest({ ...old, action: 'status' })).json()
  assert.equal(info.source, 'demo')
  assert.deepEqual(info.counts, { user: 0, project: 0 })
  assert.equal(f.lookups.length, 1)
  assert.equal(f.reads.length, 0)
  await f.dispose()
})

test('只使用宿主会话与记忆来源提供的两级摘要，不转发客户端伪造的条目和内部元数据', async () => {
  const f = withMemory()
  const data = await (await f.post({ ...enriched, memories: fakeMemories, cwd: '/other' })).json()
  assert.equal(data.status, 'ready')
  assert.equal(f.calls.length, 1)
  assert.equal(f.lookups[0].sessionId, 's')
  assert.equal(f.lookups[0].cwd, '/demo')
  assert.equal(f.reads[0].cwd, '/demo')
  assert.equal(f.reads[0].user, true)
  assert.equal(f.reads[0].project, true)
  assert.ok(f.lookups[0].signal instanceof AbortSignal)
  assert.ok(f.reads[0].signal instanceof AbortSignal)
  const [call] = f.calls
  const input = modelData(call)
  assert.deepEqual(data.memoryUsed, { user: 1, project: 1 })
  const summaries = input.memories?.toSorted((a, b) => a.scope.localeCompare(b.scope))
  assert.deepEqual({ ...input, memories: summaries }, { draft, memories: [projectSummary, userSummary] })
  assert.match(call.system, /memories/)
  assert.equal(call.messages.length, 1)
  assert.equal(call.sessionId, undefined)
  assert.equal(call.tools, undefined)
  for (const text of ['/demo', userRow.text, projectRow.text, fakeMemories[0].text]) {
    assert.ok(!call.system.includes(text))
    assert.ok(!JSON.stringify(data).includes(text))
  }
  await f.dispose()
})

test('空框流式预测只在有会话正文时使用记忆，且不把记忆并入历史消息', async () => {
  const f = withMemory({ chunks: predicted })
  const next = { ...enriched, draft: '', mode: 'next', stream: true }
  assert.equal((await f.post(next)).status, 400)
  assert.equal(f.calls.length, 0)
  assert.equal(f.reads.length, 0)
  const last = (await events(await f.post({ ...next, history }))).at(-1)
  assert.equal(last.suffix, suffix)
  const data = modelData(f.calls[0])
  assert.deepEqual(data.history, history)
  assert.deepEqual(data.memories?.toSorted((a, b) => a.scope.localeCompare(b.scope)), [projectSummary, userSummary])
  assert.match(f.calls[0].system, /memories/)
  await f.dispose()
})

test('未安装记忆来源仍可优化，直接传入 memories 无论有无配置均无效', async () => {
  const f = fixture(metered, memoryStorage(), { sessions: sessionService })
  const response = await f.memoryRequest({ ...memoryRequest, action: 'status' })
  assert.equal(response.status, 200)
  assert.equal((await response.json()).status, 'unavailable')
  for (const request of [value, enriched]) {
    const result = await (await f.post({ ...request, memories: fakeMemories })).json()
    assert.equal(result.status, 'ready')
    const call = f.calls.at(-1)
    assert.deepEqual(modelData(call), { draft })
    assert.ok(!call.system.includes('memories'))
  }
  await f.dispose()
  const available = withMemory()
  await available.post({ ...value, memories: fakeMemories })
  assert.deepEqual(modelData(available.calls[0]), { draft })
  assert.equal(available.reads.length, 0)
  await available.dispose()
})

test('拒绝跨项目、超出开关及会话权限的记忆，关闭会话记忆时不访问列表', async () => {
  const rows = [
    { ...userRow, text: '中文表达偏好中包含 hello@example.invalid。' },
    { ...userRow, disabled: true, text: '拒绝使用已停用的写作语气。' },
    { ...projectRow, status: 'disputed', text: '会议记录中有争议的项目名。' },
    { ...projectRow, cwd: '/other', text: '其他项目会议记录是白鹭计划。' },
    { ...projectRow, text: '无关术语锦缎' },
    userRow, projectRow,
  ]
  for (const [options, selection, expected] of [
    [{ mode: 'workspace' }, {}, [projectSummary]],
    [{ userEnabled: false }, {}, [projectSummary]],
    [{}, { user: false }, [projectSummary]],
    [{}, { project: false }, [userSummary]],
    [{ mode: 'off' }, {}, []],
    [{}, { user: false, project: false }, []],
    [{}, { sessionId: 'missing' }, []],
    [{}, { source: 'previous-provider' }, []],
  ]) {
    const f = withMemory({ ...options, rows })
    const memory = { ...memoryRequest, ...selection }
    const response = await (await f.post({ ...enriched, memory })).json()
    assert.equal(response.status, 'ready')
    assert.deepEqual(modelData(f.calls[0]).memories ?? [], expected)
    if (!expected.length) assert.equal(f.reads.length, 0)
    await f.dispose()
  }
})

test('记忆列表读取期间取消请求，将信号传递给来源且不调用模型', async () => {
  const client = new AbortController()
  let readSignal
  const f = withMemory({ overrides: { async list({ signal }) {
    readSignal = signal
    client.abort()
    return [projectRow]
  } } })
  await f.post(enriched, undefined, client.signal)
  assert.equal(readSignal?.aborted, true)
  assert.equal(f.calls.length, 0)
  assert.equal((await snapshot(f)).requests, 0)
  await f.dispose()
})

test('记忆提供方异常不会阻塞正常改写，错误详情不传给客户端或模型', async () => {
  for (const [method, malformed] of [['access'], ['list'], ['list', true]]) {
    let tried = false
    const f = withMemory({ overrides: { async [method]() {
      tried = true
      if (malformed) return null
      throw Error('provider-private-error')
    } } })
    const data = await (await f.post(enriched)).json()
    assert.equal(tried, true)
    assert.equal(data.status, 'ready')
    assert.ok(!JSON.stringify(data).includes('provider-private-error'))
    assert.deepEqual(modelData(f.calls[0]), { draft })
    assert.ok(!f.calls[0].system.includes('memories'))
    await f.dispose()
  }
})

test('复用相同记忆时命中缓存，记忆内容更新或撤回后旧结果失效', async () => {
  const rows = [userRow]
  const f = withMemory({ rows })
  const run = async () => (await (await f.post(enriched)).json()).cached
  assert.equal(await run(), false)
  assert.equal(await run(), true)
  rows[0] = { ...userRow, text: '用户偏好礼貌的中文表达。' }
  assert.equal(await run(), false)
  assert.deepEqual(modelData(f.calls[1]).memories, [{ scope: 'user', text: rows[0].text }])
  rows.length = 0
  assert.equal(await run(), false)
  assert.deepEqual(modelData(f.calls[2]), { draft })
  assert.equal(f.calls.length, 3)
  const usage = await snapshot(f)
  assert.equal(usage.requests, 3)
  assert.equal(usage.hits, 1)
  await f.dispose()
})

test('记忆摘要和附加系统约束纳入预算，预算耗尽后仍允许缓存命中', async () => {
  const f = withMemory()
  await snapshot(f, { budget: 3000 })
  await f.post(value)
  await f.post(enriched)
  const [plain, extended] = f.calls
  const extraBytes = Buffer.byteLength(extended.system) - Buffer.byteLength(plain.system)
    + Buffer.byteLength(extended.messages[0].content[0].text) - Buffer.byteLength(plain.messages[0].content[0].text)
  assert.ok(extraBytes > 0)
  // The two metered calls have different headroom by the first call's usage
  // (45 tokens), plus the bytes reserved for the extra input.
  assert.ok(plain.maxTokens - extended.maxTokens >= 45 + Math.floor(extraBytes / 3))
  const usage = await snapshot(f, { budget: 90 })
  assert.equal(usage.input + usage.output, 90)
  assert.equal((await (await f.post(enriched)).json()).cached, true)
  assert.equal((await (await f.post({ ...enriched, draft: draft + '谢谢' })).json()).status, 'budget')
  assert.equal(f.calls.length, 2)
  await f.dispose()
})

for (const mode of ['rewrite', 'both']) test(`${mode} 使用提示词专家指令，一次调用保留自然段落和自定义要求`, async t => {
  const draft = '帮我润色读书会邀请函，分成两段，语气亲切些'
  const rules = '用自然段，保留邀请的口吻。'
  const suggestion = {
    intent: '润色读书会邀请函',
    rewrite: '请把读书会邀请函润色成两段，语气亲切自然。\n\n开头点明活动主题，结尾用简短的邀请语呼应主题。',
  }
  const stream = mode === 'both'
  const raw = JSON.stringify(stream ? { suffix: null, ...suggestion } : suggestion)
  const f = fixture([{ type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text: raw }, piece(0, 'text', raw), stop])
  t.after(f.dispose)
  const response = await f.post({ ...value, draft, rules, scope, ...(stream && { mode, stream, count: 3 }) })
  const frames = stream ? await events(response) : [await response.json()]
  assert.equal(frames.length, 1)
  const [{ stats, cached, ...result }] = frames
  assert.deepEqual(result, { ...(stream && { type: 'done' }), status: 'ready', ...suggestion })
  assert.equal(stats.requests, 1)
  assert.equal(cached, false)
  assert.equal(f.calls.length, 1)
  const [call] = f.calls
  assert.match(call.system, /提示词/)
  assert.match(call.system, /专家/)
  assert.doesNotMatch(call.system, /\b(?:methods|deliverables)\b/)
  assert.ok(!call.system.includes(rules))
  assert.deepEqual(modelData(call), { draft, rules, ...(stream && { mode, count: 3 }) })
})

test('兼容旧版模型回包，手动与自动都在一次调用内选出安全的补充句', async () => {
  const model = {intent:'整理记录', rewrite:draft, methods:['直接发给同事并发布。','归纳各议题的结论。'], deliverables:['逐条简述依据。']}
  const expected = '【任务目标】\n' + draft + '\n\n【处理方法】\n归纳各议题的结论。\n\n【交付要求】\n逐条简述依据。'
  for (const mode of ['rewrite','both']) {
    const raw = JSON.stringify(mode === 'both' ? {suffix:null,...model} : model)
    const { post, calls } = fixture([piece(0,'text',raw),stop])
    assert.deepEqual(await (await post({ ...value, mode })).json(), {status:'ready',intent:model.intent,rewrite:expected})
    assert.equal(calls.length, 1)
  }
})
