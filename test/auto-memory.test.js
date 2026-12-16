import test from 'node:test'
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { createAutoMemory } from '../auto-memory.js'

const session = { sessionId: 'demo & mode=off', cwd: resolve('demo & workspace') }
const both = { ...session, user: true, project: true }
const style = {
  name: 'dsh-prompt-assist-style', type: 'user', title: '提示词输入偏好',
  description: '[as of 2026-12-16] 输入偏好：礼貌、简短、保留句末标点。',
  body: 'As of: 2026-12-16\n输入偏好：礼貌、简短、保留句末标点。\nDSH Prompt Assist · style/v1',
}
const row = {
  name: 'demo', type: 'feedback', description: '偏好简短的句子。', indexed: true, pinned: false,
  disabled: false, stale: false, expired: false, status: 'verified',
}
const userGroup = { scope: 'user', slug: '_user', memories: [row] }
const projectGroup = { scope: 'project', current: true, workspaceCwd: session.cwd,
  memories: [{ ...row, type: 'project', name: 'manual', status: undefined, description: '简称为云雀。' }] }

// Fixtures expose only the documented host dispatcher. No live DSH or disk data.
function adapter(routes) {
  const calls = []
  const browserPeer = {}
  const provider = createAutoMemory({ connection: {
    browserPeer,
    createSharedFetchHandler(channel) {
      assert.equal(channel, '/api')
      return {
        async fetch(req, peer) {
          assert.equal(peer, browserPeer)
          const url = new URL(req.url)
          const prefix = '/api/auto-memory/'
          assert.ok(url.pathname.startsWith(prefix))
          const route = url.pathname.slice(prefix.length)
          calls.push({ route, method: req.method, params: Object.fromEntries(url.searchParams),
            ...(req.method === 'GET' ? {} : { data: await req.json() }) })
          if (!Object.hasOwn(routes, route)) return new Response('not found', { status: 404 })
          const value = routes[route]
          return typeof value === 'function' ? value(req) : Response.json(value)
        },
      }
    },
  } })
  return { provider, calls }
}

test('自动记忆适配器仅在调用时探测，缺失或不兼容的服务明确降级', async () => {
  const missing = createAutoMemory({})
  assert.equal(missing.id, 'auto-memory')
  assert.equal(missing.label, 'DSH Auto Memory')
  await assert.rejects(missing.access(session), /unavailable/)
  for (const routes of [{}, { 'session.memory-mode': { mode: 'future' } },
    { 'session.memory-mode': { mode: 'default' }, 'config.get': { effective: { enableUserScope: 'no' } } },
    { 'session.memory-mode': { mode: 'default' }, 'config.get': {} }]) {
    const { provider, calls } = adapter(routes)
    assert.equal(calls.length, 0)
    await assert.rejects(provider.access(session), /unavailable/)
  }
})

test('准确传递会话 ID，尊重关闭、仅工作区和全局用户级限制', async () => {
  for (const mode of ['off', 'workspace', 'default']) {
    for (const enableUserScope of [undefined, false, true]) {
      const { provider, calls } = adapter({
        'session.memory-mode': { mode }, 'config.get': { effective: { enableUserScope } },
      })
      assert.deepEqual(await provider.access(session), {
        mode, userEnabled: mode === 'default' && enableUserScope !== false,
      })
      assert.deepEqual(calls[0], { route: 'session.memory-mode', method: 'GET', params: { sessionId: session.sessionId } })
      assert.equal(calls.length, mode === 'default' ? 2 : 1)
    }
  }
})

test('只转交授权范围的摘要，过滤其他工作区、证据、正文、旧项目和错配路径', async () => {
  const groups = [
    { ...userGroup, indexText: 'full index', memories: [{ ...row, body: 'raw content', evidence: { quote: 'quote' } }] },
    projectGroup,
    { ...userGroup, slug: 'another-project' }, { ...projectGroup, legacy: true },
    { ...projectGroup, current: false }, { ...projectGroup, current: 'true' },
    { ...projectGroup, workspaceCwd: resolve('other-project') }, { ...projectGroup, scope: 'other' },
  ]
  const { provider, calls } = adapter({ 'groups.list': { groups } })
  const user = { scope: 'user', text: row.description, name: row.name, type: 'feedback', pinned: false }
  const project = { scope: 'project', text: '简称为云雀。', name: 'manual', type: 'project', pinned: false, cwd: session.cwd }
  assert.deepEqual(await provider.list(session), [])
  assert.equal(calls.length, 0)
  assert.deepEqual(await provider.list(both), [user, project])
  assert.deepEqual(calls[0], { route: 'groups.list', method: 'GET', params: { cwd: session.cwd } })
  assert.deepEqual(await provider.list({ ...both, project: false }), [user])
  assert.deepEqual(calls[1].params, {})
  assert.deepEqual(await provider.list({ ...both, user: false }), [project])
  await assert.rejects(provider.list({ ...both, cwd: 'relative' }), /unavailable/)
  assert.equal(calls.length, 3)
})

test('过滤非索引、候选、禁用、过期、程序、事件及字段异常的记忆', async () => {
  const invalid = [
    { indexed: false }, { indexed: 'true' }, { pinned: 1 }, { disabled: true }, { disabled: undefined },
    { stale: true }, { expired: true }, { event: true }, { procedure: true }, { aging: true },
    { status: 'candidate' }, { status: 'superseded' }, { status: 'disputed' }, { status: 'unknown' },
    { supersededBy: 'new-name' }, { validUntilMs: 42 }, { validFromMs: Date.now() + 60000 },
    { validUntilMs: 'tomorrow' }, { validFromMs: -1 }, { scope: 'project' }, { type: 'other' },
    { description: '  ' }, { description: 'one\ntwo' }, { description: 42 }, { name: '../abc' },
  ]
  const memories = [null, ...invalid.map(changes => ({ ...row, ...changes })), { ...row, pinned: true }]
  const { provider } = adapter({ 'groups.list': { groups: [{ ...userGroup, memories }] } })
  const valid = await provider.list(both)
  assert.deepEqual(valid, [{ scope: 'user', name: row.name, type: row.type, text: row.description, pinned: true }])
  await assert.rejects(adapter({ 'groups.list': { groups: {} } }).provider.list(both), /unavailable/)
})

test('仅特定的记忆条目不存在时返回 null，缺失路由或错误目标不能被当作空白', async () => {
  const memory = { ...style, disabled: true, pinned: false }
  const { provider, calls } = adapter({ 'memory.read': { ...memory, unrelated: 'discard' } })
  assert.deepEqual(await provider.readStyle({ ...session, name: 'other', scope: 'project' }), memory)
  assert.deepEqual(calls[0], { route: 'memory.read', method: 'GET', params: { name: style.name, scope: 'user' } })
  const missing = () => Response.json({ error: 'not found' }, { status: 404 })
  assert.equal(await adapter({ 'memory.read': missing }).provider.readStyle(session), null)
  for (const routes of [{}, { 'memory.read': { ...memory, name: 'other' } },
    { 'memory.read': { ...memory, scope: 'project' } },
    { 'memory.read': () => Response.json({ error: 'unexpected' }, { status: 404 }) }]) {
    await assert.rejects(adapter(routes).provider.readStyle(session), /unavailable/)
  }
})

test('写回只允许固定用户偏好，不携带额外字段或覆盖其他记忆的状态', async () => {
  const { provider, calls } = adapter({ 'memory.write': { name: style.name, ok: true } })
  for (const bad of [{ name: 'other' }, { type: 'feedback' }, { scope: 'project' },
    { title: 'other' }, { body: 'manual' }, { description: 'x'.repeat(161) }]) {
    await assert.rejects(provider.writeStyle({ ...session, record: { ...style, ...bad } }), /unavailable/)
  }
  assert.equal(calls.length, 0)
  const record = { ...style, supersedes: 'ignored', status: 'verified', disabled: false, pinned: true }
  assert.equal(await provider.writeStyle({ ...session, record }), true)
  assert.deepEqual(calls, [{ route: 'memory.write', method: 'POST', params: {}, data: { scope: 'user', ...style } }])
  const mismatch = adapter({ 'memory.write': { ok: true, name: 'other' } })
  await assert.rejects(mismatch.provider.writeStyle({ ...session, record }), /unavailable/)
})

test('取消时停止派发或忽略延迟结果，错误不向外传播私有数据', async () => {
  const abort = new AbortController()
  const { provider, calls } = adapter({ 'groups.list': () => {
    abort.abort()
    return Response.json({ groups: [userGroup] })
  } })
  await assert.rejects(provider.list({ ...both, signal: abort.signal }), { name: 'AbortError' })
  await assert.rejects(provider.writeStyle({ ...session, record: style, signal: abort.signal }), { name: 'AbortError' })
  assert.equal(calls.length, 1)
  const bad = adapter({ 'groups.list': () => { throw Error('private record text') } })
  await assert.rejects(bad.provider.list(both), { message: 'Auto Memory unavailable' })
})
