import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createMemory } from '../memory.js'

function setup() {
  const state = { cwd: '/work/sample', clock: new Date(2026, 0, 1).getTime(), entry: null, writes: 0 }
  const source = {
    id: 'demo', label: 'Example',
    async access() { return { mode: 'default', userEnabled: true } },
    async list() { return [] },
    async readStyle() { return state.entry },
    async writeStyle({ record }) { state.entry = record; state.writes++; return true },
  }
  const sessions = { get: id => id === 's' || id === 'other' ? { header: { cwd: state.cwd } } : undefined }
  const ctx = { get: name => ({ sessions, promptAssistMemory: source })[name] }
  const memory = createMemory(ctx, { now: () => state.clock, readTimeout: 30 })
  const flags = { sessionId: 's', source: 'demo', user: true, project: true, sync: true }
  const signal = new AbortController().signal
  const call = (action, patch = {}) => memory.manage({
    action, ...flags, style: { tone: 'polite', length: 'short' }, ...patch,
  }, signal)
  const confirm = (preview, patch) => call('sync', { confirmation: preview.confirmation, ...patch })
  const recall = draft => memory.recall(flags, { draft }, signal)
  return { state, source, call, confirm, recall, memory }
}

test('只有预览后确认才写入一条用户偏好，固定字段且不保存聊天文本或统计', async () => {
  const { state, call, confirm } = setup()
  assert.equal((await call('sync')).status, 'expired')
  assert.equal((await call('preview', { style: { tone: '草稿里的内容' } })).status, 'input')
  const first = await call('preview', { draft: '不应记录的私密内容', name: 'arbitrary' })
  assert.equal(state.writes, 0)
  assert.equal(first.update, false)
  assert.equal(first.description, '[as of 2026-01-01] 输入偏好：礼貌、简短。')
  assert.equal((await confirm(first)).status, 'saved')
  assert.deepEqual(state.entry, { name: 'dsh-prompt-assist-style', title: '提示词输入偏好', type: 'user',
    description: first.description, body: 'As of: 2026-01-01\n输入偏好：礼貌、简短。\nDSH Prompt Assist · style/v1' })
  assert.equal((await confirm(first)).status, 'expired')
  assert.equal((await call('preview')).status, 'unchanged')
  const next = { style: { tone: 'direct', punctuation: 'plain' } }
  const revised = await call('preview', next)
  assert.equal(revised.update, true)
  assert.equal((await confirm(revised, next)).status, 'saved')
  assert.equal(state.entry.name, 'dsh-prompt-assist-style')
  assert.equal(state.writes, 2)
})

test('确认绑定来源、偏好、会话、工作目录和两分钟时限，随时复查授权', async () => {
  for (const patch of [{ sessionId: 'other' }, { source: 'other' }, { user: false }, { sync: false },
    { style: { length: 'normal' } }]) {
    const { state, call, confirm } = setup()
    await confirm(await call('preview'), patch)
    assert.equal(state.writes, 0)
  }
  for (const key of ['mode', 'directory', 'expiry', 'dispose', 'newer']) {
    const { call, confirm, state, source, memory } = setup()
    const preview = await call('preview')
    if (key === 'mode') source.access = async () => ({ mode: 'workspace', userEnabled: true })
    if (key === 'directory') state.cwd = '/other'
    if (key === 'expiry') state.clock += 120001
    if (key === 'dispose') memory.clear()
    if (key === 'newer') await call('preview')
    assert.notEqual((await confirm(preview)).status, 'saved')
    assert.equal(state.writes, 0)
  }
})

test('拒绝覆盖同名记录、停用或经手改的条目，也不覆盖预览后发生的修改', async () => {
  const { state, call, confirm } = setup()
  const first = await call('preview')
  state.entry = { name: 'dsh-prompt-assist-style', body: '已有的手写内容' }
  assert.equal((await confirm(first)).status, 'conflict')
  assert.equal((await call('preview')).status, 'conflict')
  state.entry = null
  await confirm(await call('preview'))
  const original = state.entry
  for (const change of [{ body: original.body + ' 手工备注' }, { disabled: true }, { title: '用户编辑过的标题' }]) {
    state.entry = { ...original, ...change }
    assert.equal((await call('preview')).status, 'conflict')
  }
  assert.equal(state.writes, 1)
})

test('只读、失败及无法回读的来源不能显示同步成功', async () => {
  const { state, call, confirm, source } = setup()
  source.writeStyle = async () => true
  assert.equal((await confirm(await call('preview'))).status, 'unconfirmed')
  source.writeStyle = undefined
  assert.equal((await call('preview')).status, 'disabled')
  assert.equal((await call('status')).writable, false)
  assert.equal(state.writes, 0)
})

test('来源卡住时按时降级，目录变化时丢弃旧条目', async () => {
  const { state, source, recall } = setup()
  const alive = setTimeout(() => {}, 1000)
  try {
    source.list = () => new Promise(() => {})
    assert.deepEqual(await recall('请帮我整理资料'), [])
  } finally { clearTimeout(alive) }
  source.list = async () => {
    state.cwd = '/new'
    return [{ scope: 'user', type: 'user', text: '偏好中文表达' }]
  }
  assert.deepEqual(await recall('请帮我整理资料'), [])
})

test('当前项目按词语相关性排序，非表达类用户信息与不相关项目不进入模型', async () => {
  const { source, recall, state } = setup()
  const row = (text, patch) => ({ scope: 'project', cwd: state.cwd, type: 'project', text, ...patch })
  source.list = async () => [
    ...['云雀计划', '云雀计划会议记录', '云雀', '无关信息'].map(s => row(s)),
    row('喜欢摄影', { scope: 'user', type: 'user' }), row('习惯直接的语气', { scope: 'user', type: 'feedback' }),
    row('会议记录中的私人细节', { validUntilMs: state.clock }),
  ]
  assert.deepEqual(await recall('云雀计划会议记录'), [
    { scope: 'project', text: '云雀计划会议记录' }, { scope: 'user', text: '习惯直接的语气' },
    { scope: 'project', text: '云雀计划' },
  ])
})
