import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'

const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
function store(initial) {
  let state = initial
  const observers = new Set()
  return {
    getSnapshot: () => state,
    subscribe(fn) { observers.add(fn); return () => observers.delete(fn) },
    update(changes) { state = { ...state, ...changes }; observers.forEach(fn => fn()) },
  }
}
function desktop(storage = new Map()) {
  const listeners = new Set()
  const localStorage = {
    getItem(key) { return storage.get(key) ?? null },
    setItem(key, value) { storage.set(key, value) },
  }
  const timers = new Map()
  const slots = {}
  const sessions = new Map()
  const requests = []
  const cleanup = []
  let plugin
  const document = {
    baseURI: 'https://local.invalid/', createElement: () => ({ remove() {} }), head: { appendChild() {} },
    addEventListener() {}, removeEventListener() {}, hasFocus: () => true,
  }
  runInNewContext(source, {
    window: {
      __ModuleLoader__: { load({ factory }) { plugin = factory(() => ({})) } },
      localStorage,
      addEventListener(name, fn) { if (name === 'storage') listeners.add(fn) },
      removeEventListener(name, fn) { if (name === 'storage') listeners.delete(fn) },
    },
    URL, AbortController,
    setTimeout(fn, ms) { timers.set(fn, ms); return fn },
    clearTimeout(fn) { timers.delete(fn) },
    document,
    fetch(url, init) {
      return new Promise(resolve => requests.push({
        payload: JSON.parse(init.body), signal: init.signal,
        // Deliberately return even after abort to test stale network results.
        reply: data => resolve({ ok: true, json: async () => data }),
        finish: text => resolve({ ok: true, json: async () => ({ status: 'ready', intent: '整理', rewrite: text }) }),
      }))
    },
  })
  plugin.apply({
    uiConversation: { userText: { createEvaluator: () => ({ text }) => text.includes('示例敏感标记') ? [{ id: 'secret' }] : [] } },
    effect(fn) { cleanup.push(fn()) },
    slots: { inject(name, fn) { fn() }, register({ name, inject }) { slots[name] = inject } },
    sessions: { scope: id => ({ get: () => ({ input: { for: () => sessions.get(id).shell } }) }) },
    modelDirectories: { directoryFor: id => ({ store: sessions.get(id).directory }) },
  })
  function mount(id = 's', draft = '原文') {
    const state = store({ draft, draftRev: 12, phase: 'plain', occurrences: [], attachmentIds: [] })
    const directory = store({ current: { provider: 'p', model: 'm' }, routable: true })
    const shell = { state, canInsertReferences: () => true, focus() {} }
    sessions.set(id, { shell, directory })
    const ctrl = slots['conversation.input.left'](id).optimizer
    assert.equal(ctrl, slots['conversation.input.dock'](id).optimizer)
    const leave = ctrl.subscribe(() => {})
    return { ctrl, shell, state, directory, requests, leave }
  }
  return {
    mount, requests, storage, localStorage, document,
    tick() {
      for (const [fn, ms] of [...timers]) if (ms === 2500) { timers.delete(fn); fn() }
    },
    sync(key) { listeners.forEach(fn => fn({ key, storageArea: localStorage })) },
    dispose() { cleanup.forEach(fn => fn?.()); assert.equal(listeners.size, 0) },
  }
}

const mount = () => desktop().mount()

test('采用时绑定自己的修订号，拒绝覆盖后不以 setDraft 重试', async () => {
  const { ctrl, requests } = mount()
  const run = ctrl.run()
  requests[0].finish('新草稿')
  await run
  let called = false
  ctrl.adopt({
    insertText(text, span) {
      called = true
      assert.equal(text, '新草稿')
      assert.deepEqual({ ...span }, { start: 0, end: 2, draftRev: 12 })
      return false
    },
  })
  assert.ok(called)
  assert.equal(ctrl.get().status, 'stale')
})

for (const [title, change] of [
  ['编辑草稿', ui => ui.state.update({ draft: '继续编辑', draftRev: 13 })],
  ['切换模型', ui => ui.directory.update({ current: { provider: 'p', model: 'm2' } })],
  ['开始发送', ui => ui.state.update({ phase: 'sending' })],
  ['加附件', ui => ui.state.update({ attachmentIds: ['id'] })],
  ['离开会话', ui => ui.leave()],
  ['用户取消', ui => ui.ctrl.close()],
]) test(title + '时中止旧请求并忽略晚到的响应', async () => {
  const ui = mount()
  const run = ui.ctrl.run()
  change(ui)
  assert.ok(ui.requests[0].signal.aborted)
  ui.requests[0].finish('旧的建议')
  await run
  assert.equal(ui.ctrl.get().status, 'idle')
})

test('再次请求时只保留新结果', async () => {
  const { ctrl, requests } = mount()
  const first = ctrl.run()
  const second = ctrl.run()
  requests[1].finish('新的结果')
  await second
  requests[0].finish('旧的结果')
  await first
  assert.equal(ctrl.get().text, '新的结果')
})

test('跳过非纯文本、引用与不可用的路由', async () => {
  const { ctrl, state, directory, requests, shell } = mount()
  shell.draftSnapshot = { quotes: [{}] }
  await ctrl.run()
  shell.draftSnapshot = {}
  state.update({ occurrences: [{}] })
  await ctrl.run()
  state.update({ occurrences: [], attachmentIds: ['id'] })
  await ctrl.run()
  state.update({ attachmentIds: [] })
  directory.update({ routable: false })
  await ctrl.run()
  assert.equal(requests.length, 0)
})

test('全局开关联动已打开、新建、重新挂载与重启后的输入框，只落盘一个偏好值', () => {
  const app = desktop()
  const a = app.mount('a')
  const b = app.mount('b', '已有的其他会话草稿')
  assert.equal(a.ctrl.get().auto, false)
  a.ctrl.toggleAuto()
  assert.equal(b.ctrl.get().auto, true)
  assert.equal(app.mount('c').ctrl.get().auto, true)
  app.tick()
  assert.equal(app.requests.length, 0)
  b.leave()
  const c = app.mount('d')
  c.ctrl.toggleAuto()
  assert.equal(a.ctrl.get().auto, false)
  const unsub = b.ctrl.subscribe(() => {})
  assert.equal(b.ctrl.get().auto, false)
  unsub()
  a.ctrl.toggleAuto()
  assert.equal(app.storage.size, 1)
  assert.ok([...app.storage.values()][0].length <= 5)
  app.dispose()
  const reopened = desktop(app.storage).mount()
  assert.equal(reopened.ctrl.get().auto, true)
  reopened.ctrl.toggleAuto()
  assert.equal(desktop(app.storage).mount().ctrl.get().auto, false)
})

test('打开或恢复其他会话不会处理旧稿，只有后续编辑会自动请求', () => {
  const app = desktop()
  app.mount('a').ctrl.toggleAuto()
  const b = app.mount('b', '不应自动上传的旧草稿')
  app.tick()
  assert.equal(app.requests.length, 0)
  b.state.update({ draft: '我刚刚输入的草稿', draftRev: 13 })
  app.tick()
  assert.equal(app.requests.length, 1)
  assert.equal(app.requests[0].payload.draft, '我刚刚输入的草稿')
})

test('关闭全局开关取消各会话计时和在途自动请求，不打断手动优化', async () => {
  const app = desktop()
  const a = app.mount('a')
  const b = app.mount('b')
  const c = app.mount('c')
  a.ctrl.toggleAuto()
  b.state.update({ draft: '等待返回的自动请求', draftRev: 13 })
  app.tick()
  const manual = c.ctrl.run()
  const d = app.mount('d')
  d.state.update({ draft: '还在倒计时的草稿', draftRev: 13 })
  a.ctrl.toggleAuto()
  app.tick()
  assert.equal(app.requests.length, 2)
  assert.equal(app.requests[0].signal.aborted, true)
  assert.equal(app.requests[1].signal.aborted, false)
  assert.equal(b.ctrl.get().status, 'idle')
  app.requests[1].finish('手动结果')
  await manual
  assert.equal(c.ctrl.get().text, '手动结果')
})

test('同源窗口接收偏好变化，清除存储时恢复默认关闭', () => {
  const app = desktop()
  const other = desktop(app.storage)
  const a = app.mount()
  const b = other.mount()
  a.ctrl.toggleAuto()
  other.sync([...app.storage.keys()][0])
  assert.equal(b.ctrl.get().auto, true)
  app.storage.clear()
  other.sync(null)
  assert.equal(b.ctrl.get().auto, false)
  other.dispose()
})

test('异常存储值不能意外启用，保存失败时提示且不自动发送', () => {
  const app = desktop()
  const a = app.mount()
  a.ctrl.toggleAuto()
  const key = [...app.storage.keys()][0]
  app.storage.set(key, 'corrupt')
  const other = desktop(app.storage)
  const b = other.mount()
  assert.equal(b.ctrl.get().auto, false)
  other.localStorage.setItem = () => { throw new Error('storage disabled') }
  b.ctrl.toggleAuto()
  assert.equal(b.ctrl.get().auto, false)
  assert.ok(b.ctrl.get().saveError)
  b.state.update({ draft: '不应自动提交的内容', draftRev: 13 })
  other.tick()
  assert.equal(other.requests.length, 0)
})

const user = text => ({ kind: 'user', messageId: text, source: { kind: 'user' }, content: [{ type: 'text', text }] })
const assistant = text => ({ kind: 'assistant', messageId: text, blocks: [{ kind: 'text', text }] })
const flush = () => new Promise(resolve => setImmediate(resolve))

function composer(draft = '', nodes = [user('讨论会议'), assistant('请继续')]) {
  const app = desktop()
  const session = app.mount('a', draft)
  const { ctrl, state } = session
  const handlers = new Map()
  const attributes = new Map()
  const editor = app.document.activeElement = {
    isContentEditable: true,
    addEventListener: (k, fn) => handlers.set(k, fn),
    removeEventListener: k => handlers.delete(k),
    hasAttribute: key => attributes.has(key),
    setAttribute: (k, v) => attributes.set(k, v),
    removeAttribute: k => attributes.delete(k),
    style: {
      getPropertyValue: k => attributes.get(k) ?? '',
      setProperty: (k, v) => attributes.set(k, v),
      removeProperty: k => attributes.delete(k),
    },
  }
  const insertions = []
  const actions = {
    captureInsertion() {
      const { draft, draftRev } = state.getSnapshot()
      return { start: draft.length, end: draft.length, draftRev }
    },
    insertText(text, span) {
      insertions.push({ text, ...span })
      return true
    },
  }
  const unbind = ctrl.bind({ ...editor, querySelector: () => editor }, actions)
  ctrl.setNodes(nodes)
  function press(key = 'Tab', options = {}) {
    let consumed = false
    handlers.get('keydown')({ target: editor, key, preventDefault() { consumed = true }, stopPropagation() {}, ...options })
    return consumed
  }
  return { ...session, app, press, insertions, actions, editor, handlers, attributes, unbind }
}

test('空框需要上下文，第一次 Tab 只预览，再次采纳时只写草稿', async () => {
  const ui = composer('', [])
  assert.equal(ui.press(), false)
  ui.ctrl.setNodes([user('会议记录'), assistant('会议安排')])
  assert.ok(ui.press())
  assert.ok(ui.press())
  assert.equal(ui.requests.length, 1)
  assert.deepEqual(ui.requests[0].payload, { provider: 'p', model: 'm', mode: 'next', draft: '',
    history: [{ role: 'user', text: '会议记录' }, { role: 'assistant', text: '会议安排' }] })
  ui.requests[0].reply({ status: 'keep', suffix: '请整理待办事项。' })
  await flush()
  assert.equal(ui.state.getSnapshot().draft, '')
  assert.ok(ui.attributes.has('data-dpa-ghost'))
  assert.ok(ui.press('Tab', { repeat: true }))
  assert.equal(ui.insertions.length, 0)
  assert.ok(ui.press())
  assert.deepEqual(ui.insertions, [{ text: '请整理待办事项。', start: 0, end: 0, draftRev: 12 }])
  assert.equal(ui.attributes.size, 0)
  ui.unbind()
  assert.equal(ui.handlers.size, 0)
})

test('忽略输入法组合、宿主菜单、快捷键、错误目标和不可编辑状态', () => {
  const ui = composer()
  for (const options of [{ shiftKey: true }, { ctrlKey: true }, { altKey: true }, { metaKey: true },
    { target: {} }, { repeat: true }, { isComposing: true }, { keyCode: 229 }, { defaultPrevented: true }]) {
    assert.equal(ui.press('Tab', options), false)
  }
  ui.attributes.set('data-composer-composing', '')
  assert.equal(ui.press(), false)
  ui.attributes.clear()
  ui.state.update({ occurrences: [{}] })
  assert.equal(ui.press(), false)
  ui.state.update({ occurrences: [], phase: 'sending' })
  assert.equal(ui.press(), false)
  assert.equal(ui.requests.length, 0)
})

test('半句按长度分流，光标不在末尾时不追加，Esc 丢弃预览', async () => {
  const ui = composer()
  ui.ctrl.toggleAuto()
  ui.state.update({ draft: '请把', draftRev: 13 })
  ui.app.tick()
  assert.equal(ui.requests[0].payload.mode, 'complete')
  ui.requests[0].reply({ status: 'keep', suffix: '会议整理好。' })
  await flush()
  assert.ok(ui.press('Escape'))
  assert.equal(ui.attributes.size, 0)
  ui.state.update({ draft: '请把这段会议记录', draftRev: 14 })
  ui.app.tick()
  assert.equal(ui.requests[1].payload.mode, 'both')
  ui.requests[1].reply({ status: 'ready', suffix: '整理好。', rewrite: '这段会议记录', intent: '整理' })
  await flush()
  ui.actions.captureInsertion = () => ({ start: 0, end: 0, draftRev: 14 })
  assert.equal(ui.press(), false)
  assert.equal(ui.insertions.length, 0)
  ui.handlers.get('blur')()
  assert.equal(ui.attributes.size, 0)
  assert.equal(ui.ctrl.get().status, 'ready')
})

test('停止续写后忽略迟到的旧预测，关闭上下文后手动优化不传历史', async () => {
  const ui = composer()
  const other = ui.app.mount('b')
  assert.ok(ui.press())
  other.ctrl.toggleTab()
  assert.ok(ui.requests[0].signal.aborted)
  assert.equal(ui.press(), false)
  ui.requests[0].reply({ status: 'keep', suffix: '旧预测' })
  await flush()
  assert.equal(ui.attributes.size, 0)
  other.ctrl.toggleTab()
  other.ctrl.toggleContext()
  assert.equal(ui.press(), false)
  ui.state.update({ draft: '请整理上文', draftRev: 13 })
  const pending = ui.ctrl.run()
  assert.equal(ui.requests[1].payload.history, undefined)
  ui.requests[1].finish('请整理上面的内容')
  await pending
  assert.equal(desktop(ui.app.storage).mount().ctrl.get().context, false)
  assert.equal(desktop(ui.app.storage).mount().ctrl.get().tab, true)
  assert.ok([...ui.app.storage.values()].every(v => ['true','false'].includes(v)))
})

test('仅保留用户与助手已完成的正文，检测敏感内容后再截断', () => {
  const ui = composer('', [
    user('请帮忙'), { ...user('系统提示'), source: { kind: 'system' } },
    { ...user('未发送'), messageId: undefined }, { ...assistant('中断'), interrupted: true },
    { ...assistant('工具'), blocks: [{ kind: 'text', text: '工具说明' }, { kind: 'tool-call' }] },
    user('一'.repeat(1200) + '示例敏感标记'), user('密码：演示样本'), user('/command'),
    { ...assistant('回复'), blocks: [{ kind: 'reasoning', text: '隐藏' }, { kind: 'text', text: '回复' }] },
  ])
  assert.ok(ui.press())
  assert.deepEqual(ui.requests[0].payload.history, [{ role: 'user', text: '请帮忙' }, { role: 'assistant', text: '回复' }])
  ui.ctrl.setNodes([user('新问题')])
  assert.ok(ui.requests[0].signal.aborted)
  ui.ctrl.setNodes(Array.from({ length: 9 }, (_, n) => user(String(n).repeat(1400).replaceAll(/\d/g, '字'))))
  assert.ok(ui.press())
  const rows = ui.requests[1].payload.history
  assert.equal(rows.length, 5)
  assert.ok(rows.every(r => r.text.length === 1000))
  ui.ctrl.close()
  ui.ctrl.setNodes(Array.from({ length: 9 }, (_, n) => user(String(n))))
  assert.ok(ui.press())
  assert.equal(ui.requests[2].payload.history.map(r => r.text).join(''), '345678')
})

test('方向键移开光标时立即撤回灰字，不等待编辑器的异步选区更新', async () => {
  const ui = composer()
  ui.ctrl.toggleAuto()
  ui.state.update({ draft: '请把这段会议记录', draftRev: 13 })
  ui.app.tick()
  ui.requests[0].reply({ status: 'keep', suffix: '整理成摘要。' })
  await flush()
  assert.ok(ui.attributes.has('data-dpa-ghost'))
  ui.handlers.get('keyup')?.({ key: 'ArrowLeft' })
  assert.equal(ui.attributes.has('data-dpa-ghost'), false)
  assert.equal(ui.press(), false)
  assert.equal(ui.insertions.length, 0)
  ui.unbind()
  assert.equal(ui.handlers.size, 0)
})
