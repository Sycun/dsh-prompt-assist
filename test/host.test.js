import { test } from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'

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

function fixture(chunks) {
  let route, dispose
  const calls = []
  apply({
    effect(fn) { dispose = fn() },
    connection: { fetch: { register(spec) { route = spec } } },
    llm: {
      async prepareCall(config, signal, select) {
        signal.throwIfAborted()
        const controls = select({}, { reasoning: { efforts: [{ id: 'off' }] } })
        return { config: { ...config, ...controls }, async *stream(options) {
          calls.push(options)
          if (chunks instanceof Error) throw chunks
          yield* chunks
        } }
      },
    },
  })
  const post = async (data = value, type = 'application/json', signal) =>
    route.fetch(new Request('http://localhost' + route.path, {
      method: 'POST', body: JSON.stringify(data), headers: { 'content-type': type }, signal,
    }))
  return { post, route, calls, dispose }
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
