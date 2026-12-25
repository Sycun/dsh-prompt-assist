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
  const react = {
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat() }),
    useSyncExternalStore: (_, get) => get(),
  }
  const document = {
    baseURI: 'https://local.invalid/', createElement: () => ({ remove() {} }), head: { appendChild() {} },
    addEventListener() {}, removeEventListener() {}, hasFocus: () => true,
  }
  runInNewContext(source, {
    window: {
      __ModuleLoader__: { load({ factory }) { plugin = factory(() => react) } },
      localStorage,
      addEventListener(name, fn) { if (name === 'storage') listeners.add(fn) },
      removeEventListener(name, fn) { if (name === 'storage') listeners.delete(fn) },
    },
    URL, AbortController, TextDecoder, crypto: globalThis.crypto,
    setTimeout(fn, ms) { timers.set(fn, ms); return fn },
    clearTimeout(fn) { timers.delete(fn) },
    document,
    fetch(url, init) {
      return new Promise(resolve => requests.push({
        payload: JSON.parse(init.body), signal: init.signal,
        // Deliberately return even after abort to test stale network results.
        reply: (data, status = 200) => resolve(Response.json(data, { status })),
        stream() {
          let controller
          const body = new ReadableStream({ start(c) { controller = c } })
          resolve(new Response(body, { headers: { 'content-type': 'application/x-ndjson; charset=utf-8' } }))
          return controller
        },
        finish: text => resolve({ ok: true, json: async () => ({ status: 'ready', intent: '整理', rewrite: text }) }),
      }))
    },
  })
  plugin.apply({
    uiConversation: { userText: { createEvaluator: () => ({ text }) => text.includes('示例敏感标记') ? [{ id: 'secret' }] : [] } },
    effect(fn) { cleanup.push(fn()) },
    slots: { inject(name, fn) { fn() }, register({ name, inject }, Component) { slots[name] = { inject, Component } } },
    sessions: { scope: id => ({ get: () => ({ input: { for: () => sessions.get(id).shell } }) }) },
    modelDirectories: { directoryFor: id => ({ store: sessions.get(id).directory }) },
  })
  function mount(id = 's', draft = '原文') {
    const state = store({ draft, draftRev: 12, phase: 'plain', occurrences: [], attachmentIds: [] })
    const directory = store({ current: { provider: 'p', model: 'm' }, status: 'ready', pending: null, routable: true })
    const shell = { state, canInsertReferences: () => true, focus() {} }
    sessions.set(id, { shell, directory })
    const ctrl = slots['conversation.input.left'].inject(id).optimizer
    const dock = slots['conversation.input.dock']
    assert.equal(ctrl, dock.inject(id).optimizer)
    const preview = inputActions => dock.Component({ optimizer: ctrl, inputActions })
    const leave = ctrl.subscribe(() => {})
    return { ctrl, shell, state, directory, requests, leave, preview }
  }
  return {
    mount, requests, storage, localStorage, document,
    tick(delay = 2500) {
      for (const [fn, ms] of [...timers]) if (ms === delay) { timers.delete(fn); fn() }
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

function composer(draft = '', nodes = [user('讨论会议'), assistant('请继续')], prefs = new Map()) {
  const app = desktop(prefs)
  const session = app.mount('a', draft)
  const { ctrl, state } = session
  const handlers = new Map()
  const attributes = new Map()
  const editor = app.document.activeElement = {
    isContentEditable: true,
    addEventListener: (k, fn, capture) => handlers.set(k === 'keydown' && capture ? 'captureKey' : k, fn),
    removeEventListener: (k, fn, capture) => handlers.delete(k === 'keydown' && capture ? 'captureKey' : k),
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
  const { scope } = ui.requests[0].payload
  assert.match(scope, /^[a-f0-9]{32}$/)
  assert.deepEqual(ui.requests[0].payload, { provider: 'p', model: 'm', mode: 'next', draft: '',
    scope, count: 3, stream: true,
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

const frame = event => Buffer.from(JSON.stringify(event) + '\n', 'utf8')
const delta = suffix => frame({ type: 'delta', suffix })
const done = (suffix, extra = {}) => frame({ type: 'done', status: 'keep', suffix, ...extra })
const ghostText = ui => JSON.parse(ui.attributes.get('--dpa-suffix') ?? 'null')

const autoComposer = (nodes, draft = '') => composer(draft, nodes,
  new Map([['dsh-prompt-optimizer.autoPreview.v1', 'true']]))

// DSH can leave focus on the page when it replaces the new-session composer.
function firstTurn(running = true) {
  const ui = autoComposer([])
  const { document } = ui.app
  const main = { dataset: { conversationVariant: 'main', conversationSession: 'a' } }
  document.body = {}
  document.documentElement = {}
  document.activeElement = document.body
  document.querySelector = () => null
  document.getSelection = () => ({ isCollapsed: true })
  document.querySelectorAll = () => [ui.editor]
  ui.editor.closest = selector => selector === '[data-conversation-content]' ? main : null
  ui.editor.checkVisibility = () => true
  let focused = 0
  ui.shell.focus = () => {
    focused++
    document.activeElement = ui.editor
    ui.handlers.get('focus')()
  }
  const question = user('请翻译这句话')
  ui.ctrl.setNodes([question], true, running)
  const finish = () => ui.ctrl.setNodes([question, assistant('译文')], false)
  return { ...ui, document, main, finish, focused: () => focused }
}

function focusTranscript(ui) {
  // The DSH chat list is a focusable scroll container with a direct flow column.
  const list = {
    tabIndex: -1, tagName: 'DIV',
    closest: selector => ui.editor.closest(selector),
    querySelector: selector => selector === ':scope > [data-chat-flow]' ? {} : null,
    scrollHeight: 300, clientHeight: 200, scrollTop: 100,
  }
  ui.document.activeElement = list
  return list
}

test('生成时点击当前主会话正文，首轮完成后无需再点输入框即可采纳', async () => {
  const ui = firstTurn()
  const list = focusTranscript(ui)
  ui.finish()
  ui.app.tick(400)
  assert.equal(ui.requests.length, 1)
  assert.equal(ui.document.activeElement, list)
  ui.requests[0].reply({ status: 'keep', suffix: '请逐词解释。' })
  await flush()
  assert.equal(ui.document.activeElement, ui.editor)
  assert.equal(ghostText(ui), '请逐词解释。')
  assert.ok(ui.press())
  assert.equal(ui.insertions[0].text, '请逐词解释。')
})

test('浏览旧消息、选择文字、聚焦其他会话或消息内的交互控件时不回焦', () => {
  for (const change of [
    list => { list.scrollTop = 0 },
    list => { list.closest = () => ({}) },
    list => { list.querySelector = () => null },
    list => { list.tagName = 'BUTTON' },
    list => { list.isContentEditable = true },
    list => { list.tabIndex = 0 },
    (_, ui) => { ui.document.getSelection = () => ({ isCollapsed: false }) },
  ]) {
    const ui = firstTurn()
    const list = focusTranscript(ui)
    change(list, ui)
    ui.finish()
    ui.app.tick(400)
    assert.equal(ui.requests.length, 0)
    assert.equal(ui.focused(), 0)
  }
})

test('首轮结束时焦点落在页面，自动恢复主输入框，直接按一次 Tab 采纳', async () => {
  for (const root of ['body', 'documentElement']) {
    const ui = firstTurn()
    ui.document.activeElement = ui.document[root]
    ui.finish()
    ui.handlers.get('blur')()
    ui.app.tick(400)
    assert.equal(ui.requests.length, 1)
    ui.requests[0].reply({ status: 'keep', suffix: '请逐词解释。' })
    await flush()
    assert.equal(ui.document.activeElement, ui.editor)
    assert.equal(ghostText(ui), '请逐词解释。')
    assert.deepEqual(ui.insertions, [])
    assert.ok(ui.press())
    assert.deepEqual(ui.insertions, [{ text: '请逐词解释。', start: 0, end: 0, draftRev: 12 }])
    ui.app.tick(400)
    assert.equal(ui.requests.length, 1)
  }
})

test('首轮回答已完成但会话状态稍后才空闲，预测返回前失焦也能显示', async () => {
  const ui = firstTurn()
  ui.document.activeElement = ui.editor
  ui.ctrl.setNodes([user('请翻译这句话'), assistant('译文')], true)
  ui.app.tick(400)
  assert.equal(ui.requests.length, 0)
  ui.finish()
  ui.app.tick(400)
  ui.document.activeElement = ui.document.body
  ui.handlers.get('blur')()
  ui.requests[0].reply({ status: 'keep', suffix: '请逐词解释。' })
  await flush()
  assert.equal(ghostText(ui), '请逐词解释。')
  assert.equal(ui.document.activeElement, ui.editor)
  assert.ok(ui.press())
  assert.equal(ui.insertions.length, 1)
})

test('首轮自动回焦不打断其他控件、选区、弹窗、后台窗口或多会话编辑', () => {
  for (const change of [
    ui => { ui.document.activeElement = { tagName: 'INPUT' } },
    ui => { ui.document.getSelection = () => ({ isCollapsed: false }) },
    ui => { ui.document.querySelector = () => ({ role: 'dialog' }) },
    ui => { ui.document.hidden = true },
    ui => { ui.document.hasFocus = () => false },
    ui => { ui.editor.checkVisibility = () => false },
    ui => { ui.document.querySelectorAll = () => [ui.editor, ui.editor] },
    ui => { ui.main.dataset.conversationVariant = 'embedded' },
    ui => { ui.main.dataset.conversationSession = 'b' },
    ui => ui.attributes.set('data-composer-composing', ''),
    ui => ui.attributes.set('--dsh-composer-hint', 'hint'),
    ui => ui.state.update({ draft: '自己的草稿', draftRev: 13 }),
    ui => ui.ctrl.toggleAuto(),
  ]) {
    const ui = firstTurn()
    ui.finish()
    change(ui)
    ui.app.tick(400)
    assert.equal(ui.focused(), 0)
    assert.equal(ui.requests.length, 0)
  }
})

test('首轮预测中用户切去搜索框，结果不能抢焦点，回到空框后复用', async () => {
  const ui = firstTurn()
  ui.finish()
  ui.app.tick(400)
  const search = { tagName: 'INPUT' }
  ui.document.activeElement = search
  ui.handlers.get('blur')()
  ui.requests[0].reply({ status: 'keep', suffix: '请逐词解释。' })
  await flush()
  assert.equal(ui.document.activeElement, search)
  assert.equal(ghostText(ui), null)
  ui.document.activeElement = ui.editor
  ui.handlers.get('focus')()
  ui.app.tick(400)
  assert.equal(ghostText(ui), '请逐词解释。')
  assert.equal(ui.requests.length, 1)
})

test('加载已有对话不会自行回焦，回答后没有候选也不改变焦点', async () => {
  const old = firstTurn(false)
  old.finish()
  old.app.tick(400)
  assert.equal(old.requests.length, 0)
  assert.equal(old.focused(), 0)
  const ui = firstTurn()
  ui.finish()
  ui.app.tick(400)
  ui.requests[0].reply({ status: 'keep' })
  await flush()
  assert.equal(ui.focused(), 0)
  assert.equal(ghostText(ui), null)
})

test('回答结束后空框自动显示可采纳的灰字，第一次 Tab 直接写入，不发送', async () => {
  const ui = autoComposer([])
  const nodes = [user('整理会议'), assistant('会议纪要已整理好。')]
  ui.ctrl.setNodes(nodes, true)
  ui.app.tick(400)
  assert.equal(ui.requests.length, 0)
  ui.ctrl.setNodes(nodes, false)
  ui.app.tick(400)
  assert.equal(ui.requests.length, 1)
  const { draft, mode, history, stream } = ui.requests[0].payload
  assert.deepEqual({ draft, mode, stream }, { draft: '', mode: 'next', stream: false })
  assert.deepEqual(history.map(h => h.text), ['整理会议', '会议纪要已整理好。'])
  ui.ctrl.setNodes(structuredClone(nodes))
  assert.equal(ui.requests[0].signal.aborted, false)
  assert.equal(ghostText(ui), null)
  ui.requests[0].reply({ status: 'keep', suffix: '请列出待办事项。' })
  await flush()
  assert.equal(ghostText(ui), '请列出待办事项。')
  assert.equal(ui.state.getSnapshot().draft, '')
  assert.deepEqual(ui.insertions, [])
  assert.ok(ui.press())
  assert.deepEqual(ui.insertions, [{ text: '请列出待办事项。', start: 0, end: 0, draftRev: 12 }])
  assert.equal(ghostText(ui), null)
  ui.app.tick(400)
  assert.equal(ui.requests.length, 1)
})

test('已有回答的空框只在前台聚焦时请求，短暂失焦复用结果，Esc 后同轮不再打扰', async () => {
  const ui = autoComposer()
  ui.app.document.activeElement = null
  ui.app.tick(400)
  assert.equal(ui.requests.length, 0)
  ui.app.document.activeElement = ui.editor
  ui.handlers.get('focus')()
  ui.handlers.get('focus')()
  ui.app.tick(400)
  assert.equal(ui.requests.length, 1)
  ui.requests[0].reply({ status: 'keep', suffix: '请整理关键结论。' })
  await flush()
  ui.handlers.get('blur')()
  assert.equal(ghostText(ui), null)
  ui.handlers.get('focus')()
  ui.app.tick(400)
  assert.equal(ghostText(ui), '请整理关键结论。')
  assert.ok(ui.press('Escape'))
  ui.handlers.get('focus')()
  ui.app.tick(400)
  assert.equal(ghostText(ui), null)
  assert.equal(ui.requests.length, 1)
  ui.ctrl.setNodes([user('还有吗'), assistant('还有后续安排。')])
  ui.app.tick(400)
  assert.equal(ui.requests.length, 2)
  ui.unbind()
  assert.ok(ui.requests[1].signal.aborted)
  assert.equal(ui.handlers.size, 0)
})

test('新会话、等待回答、工具调用、中断和被过滤的最后一条回答均不自动预测', () => {
  const past = [user('会议'), assistant('记录')]
  for (const nodes of [[], [...past, user('接着说')], [...past, { ...assistant('中断'), interrupted: true }],
    [...past, { ...assistant('工具'), blocks: [{ kind: 'text', text: '说明' }, { kind: 'tool-call' }] }],
    [...past, assistant('示例敏感标记')], [...past, assistant('')]]) {
    const ui = autoComposer(nodes)
    ui.app.tick(400)
    assert.equal(ui.requests.length, 0)
  }
})

test('预测中短暂失焦不重复请求，后台返回的灰字只在重新聚焦时展示和计数', async () => {
  const ui = autoComposer()
  ui.ctrl.toggleLearn()
  ui.ctrl.close()
  ui.handlers.get('focus')()
  ui.app.tick(400)
  ui.app.document.activeElement = null
  ui.handlers.get('blur')()
  assert.equal(ui.requests[0].signal.aborted, false)
  ui.requests[0].reply({ status: 'keep', suffix: '请整理待办。' })
  await flush()
  assert.equal(ghostText(ui), null)
  assert.equal(ui.ctrl.get().profile.shown, 0)
  ui.app.document.activeElement = ui.editor
  ui.handlers.get('focus')()
  ui.app.tick(400)
  assert.equal(ghostText(ui), '请整理待办。')
  assert.equal(ui.ctrl.get().profile.shown, 1)
  assert.equal(ui.requests.length, 1)
  assert.ok(ui.press())
  assert.equal(ui.insertions[0].text, '请整理待办。')
})

test('同一条回答被改为中断或工具调用时取消预测，丢弃失焦期间缓存的候选', async () => {
  for (const patch of [{ interrupted: true }, { blocks: [{ kind: 'tool-call' }] }]) {
    const ui = autoComposer()
    ui.app.tick(400)
    ui.ctrl.setNodes([user('讨论会议'), { ...assistant('请继续'), ...patch }])
    assert.ok(ui.requests[0].signal.aborted)
    ui.requests[0].reply({ status: 'keep', suffix: '旧建议' })
    await flush()
    assert.equal(ghostText(ui), null)
    ui.ctrl.setNodes([user('话题'), assistant('新回答')])
    ui.app.tick(400)
    ui.requests[1].reply({ status: 'keep', suffix: '新建议' })
    await flush()
    ui.handlers.get('blur')()
    ui.ctrl.setNodes([user('话题'), { ...assistant('新回答'), ...patch }])
    ui.handlers.get('focus')()
    ui.app.tick(400)
    assert.equal(ghostText(ui), null)
    assert.equal(ui.requests.length, 2)
  }
})

test('自动空框预测发出前复核焦点、开关、编辑状态和模型，手动 Tab 保留优先权', () => {
  for (const change of [
    ui => { ui.app.document.hidden = true },
    ui => { ui.app.document.hasFocus = () => false },
    ui => { ui.shell.canInsertReferences = () => false },
    ui => ui.attributes.set('data-composer-composing', ''),
    ui => ui.attributes.set('aria-activedescendant', 'menu'),
    ui => ui.attributes.set('--dsh-composer-hint', 'hint'),
    ui => ui.state.update({ attachmentIds: ['one'] }),
    ui => ui.state.update({ draft: '正在编辑', draftRev: 13 }),
    ui => ui.directory.update({ routable: false }),
    ui => ui.ctrl.settings(), ui => ui.ctrl.toggleAuto(), ui => ui.ctrl.toggleTab(),
    ui => ui.ctrl.toggleContext(), ui => ui.leave(), ui => ui.unbind(),
  ]) {
    const ui = autoComposer()
    change(ui)
    ui.app.tick(400)
    assert.equal(ui.requests.length, 0)
  }
  const manual = autoComposer()
  assert.ok(manual.press())
  manual.app.tick(400)
  assert.equal(manual.requests.length, 1)
  assert.ok(manual.requests[0].payload.stream)
})

test('自动预测没有合格候选时保持空白，同一条回答不会反复请求', async () => {
  const ui = autoComposer()
  ui.app.tick(400)
  ui.requests[0].reply({ status: 'keep' })
  await flush()
  assert.equal(ui.ctrl.get().status, 'idle')
  ui.ctrl.setNodes([user('讨论会议'), assistant('请继续')])
  ui.handlers.get('focus')()
  ui.app.tick(400)
  assert.equal(ui.requests.length, 1)
  assert.ok(ui.press())
  assert.equal(ui.requests.length, 2)
})

test('输入文字或开始新一轮时撤回空框预测，不接受迟到的结果', async () => {
  for (const change of [
    ui => ui.state.update({ draft: '我', draftRev: 13 }),
    ui => ui.ctrl.setNodes([user('讨论会议'), assistant('请继续')], true),
    ui => ui.ctrl.setNodes([user('新问题')]),
    ui => ui.handlers.get('compositionstart')(),
    ui => ui.ctrl.toggleAuto(),
  ]) {
    const ui = autoComposer()
    ui.app.tick(400)
    change(ui)
    assert.ok(ui.requests[0].signal.aborted)
    ui.requests[0].reply({ status: 'keep', suffix: '迟到的结果' })
    await flush()
    assert.equal(ghostText(ui), null)
    assert.equal(ui.insertions.length, 0)
  }
})

test('跨 UTF-8 字节和多行分包只展示完整增量，提前 Tab 不采纳，done 后只插入终稿', async () => {
  const ui = composer()
  assert.ok(ui.press())
  const stream = ui.requests[0].stream()
  const first = delta('请整')
  const split = first.indexOf('请') + 1
  assert.ok(split > 1)
  stream.enqueue(first.subarray(0, split))
  await flush()
  assert.equal(ghostText(ui), null)
  assert.ok(ui.press())
  assert.equal(ui.requests.length, 1)
  stream.enqueue(first.subarray(split))
  await flush()
  assert.equal(ui.ctrl.get().status, 'loading')
  assert.equal(ghostText(ui), '请整')
  assert.ok(ui.attributes.has('data-dpa-streaming'))
  assert.ok(ui.press())
  assert.deepEqual(ui.insertions, [])
  stream.enqueue(Buffer.concat([delta('请整理'), delta('请整理要点')]))
  await flush()
  assert.equal(ghostText(ui), '请整理要点')
  stream.enqueue(delta(''))
  await flush()
  assert.equal(ghostText(ui), null)
  assert.equal(ui.attributes.has('data-dpa-streaming'), false)
  stream.enqueue(done('请整理要点。', { cached: true }).subarray(0, -1))
  stream.close()
  await flush()
  assert.equal(ui.ctrl.get().status, 'ghost')
  assert.equal(ui.ctrl.get().cached, true)
  assert.equal(ghostText(ui), '请整理要点。')
  assert.ok(ui.press())
  assert.deepEqual(ui.insertions, [{ text: '请整理要点。', start: 0, end: 0, draftRev: 12 }])
  assert.equal(ui.attributes.size, 0)
})

test('继续编辑时取消旧流，迟到的 delta 和 done 都不能覆盖新续写', async () => {
  const ui = composer()
  ui.ctrl.toggleAuto()
  ui.state.update({ draft: '整理', draftRev: 13 })
  ui.app.tick()
  const old = ui.requests[0].stream()
  old.enqueue(delta('上一段'))
  await flush()
  assert.equal(ghostText(ui), '上一段')
  assert.ok(ui.press())
  assert.equal(ui.insertions.length, 0)
  ui.state.update({ draft: '整理会议', draftRev: 14 })
  assert.ok(ui.requests[0].signal.aborted)
  assert.equal(ghostText(ui), null)
  ui.app.tick()
  const current = ui.requests[1].stream()
  current.enqueue(delta('记录'))
  await flush()
  assert.equal(ghostText(ui), '记录')
  old.enqueue(Buffer.concat([delta('过时的临时结果'), done('过时的最终结果')]))
  old.close()
  await flush()
  assert.equal(ghostText(ui), '记录')
  current.enqueue(done('记录中的要点。'))
  current.close()
  await flush()
  assert.ok(ui.press())
  assert.deepEqual(ui.insertions, [{ text: '记录中的要点。', start: 4, end: 4, draftRev: 14 }])
})

test('截断的 NDJSON 流没有终态，撤下预览并禁止写入', async () => {
  const ui = composer()
  assert.ok(ui.press())
  const stream = ui.requests[0].stream()
  stream.enqueue(delta('未完成的文字'))
  await flush()
  assert.equal(ghostText(ui), '未完成的文字')
  stream.close()
  await flush()
  assert.equal(ui.ctrl.get().status, 'incomplete')
  assert.equal(ghostText(ui), null)
  ui.ctrl.adopt(ui.actions, true)
  assert.deepEqual(ui.insertions, [])
})

test('Alt+上下键在去重后的多个候选间循环，采纳所选内容且不追加请求', async () => {
  const ui = composer()
  const items = ['列出要点。', '列出待办。', '按议题整理。']
  assert.ok(ui.press())
  ui.requests[0].reply({ status: 'keep', suffix: items[0], candidates: [items[0], items[0], ...items.slice(1)] })
  await flush()
  assert.equal(ghostText(ui), items[0])
  assert.equal(ui.press('ArrowDown'), false)
  assert.equal(ui.press('ArrowDown', { altKey: true, isComposing: true }), false)
  ui.attributes.set('aria-activedescendant', 'host-menu')
  assert.equal(ui.press('ArrowDown', { altKey: true }), false)
  ui.attributes.delete('aria-activedescendant')
  assert.equal(ghostText(ui), items[0])
  for (const [key, index] of [['ArrowUp', 2], ['ArrowDown', 0], ['ArrowDown', 1]]) {
    assert.ok(ui.press(key, { altKey: true }))
    ui.handlers.get('keyup')({ key, altKey: true })
    assert.equal(ghostText(ui), items[index])
    assert.equal(ui.ctrl.get().index, index)
  }
  assert.ok(ui.press())
  assert.equal(ui.insertions[0].text, items[1])
  assert.equal(ui.requests.length, 1)
  assert.equal(ui.press('ArrowDown', { altKey: true }), false)
})

test('相关性筛选纳入较早但相关的需求，保留最近一问一答并按时间排序', async () => {
  const old = '青松团队云雀计划的交付重点'
  const nodes = [user(old), user('蛋糕'), user('飞机'), user('火车'), user('自行车'),
    user('下一步'), assistant('请明确主题')]
  const ui = composer('概括青松团队云雀计划', nodes)
  const inspect = async () => {
    const pending = ui.ctrl.run()
    const request = ui.requests.at(-1)
    request.finish('示例')
    await pending
    return request.payload.history.map(row => row.text)
  }
  assert.deepEqual(await inspect(), [old, '飞机', '火车', '自行车', '下一步', '请明确主题'])
  ui.state.update({ draft: '介绍交通工具', draftRev: 13 })
  assert.deepEqual(await inspect(), ['蛋糕', '飞机', '火车', '自行车', '下一步', '请明确主题'])
})

test('仅继承旧包的三个开关，新包设置优先，不迁移学习记录或内容', () => {
  const legacy = 'dsh-prompt-optimizer.'
  const modern = 'dsh-prompt-assist.'
  const values = new Map([
    [legacy + 'autoPreview.v1', 'true'], [legacy + 'tab.v1', 'false'], [legacy + 'context.v1', 'false'],
    [legacy + 'learning.v1', 'true'], [legacy + 'counts.v1', '{"accepted":9}'],
  ])
  const original = new Map(values)
  const a = desktop(values).mount()
  assert.equal(a.ctrl.get().auto, true)
  assert.equal(a.ctrl.get().context, false)
  assert.equal(a.ctrl.get().tab, false)
  assert.equal(a.ctrl.get().learn, false)
  assert.equal(a.ctrl.get().profile.accepted, 0)
  assert.deepEqual(values, original)
  a.ctrl.toggleTab()
  a.ctrl.toggleContext()
  a.ctrl.toggleAuto()
  for (const [k, v] of original) assert.equal(values.get(k), v)
  assert.equal(values.get(modern + 'autoPreview.v1'), 'false')
  const b = desktop(values).mount()
  assert.equal(b.ctrl.get().auto, false)
  assert.equal(b.ctrl.get().context, true)
  assert.equal(b.ctrl.get().tab, true)
})

const optionsKey = 'dsh-prompt-assist.options.v1'
const savedOptions = { count: 2, delay: 1200, rules: '保留产品名称，省去重复表述。', terms: ['云雀计划', '青松团队'] }
const legacyOptions = (provider, model) => JSON.stringify({ ...savedOptions, route: JSON.stringify([provider, model]) })

test('旧版指定的模型仍可用或已下架时，续写、手动联想和整段优化都只走当前会话', async () => {
  const ui = composer('', [], new Map([[optionsKey, legacyOptions('custom', 'quick')]]))
  const groups = [{ id: 'custom', name: '自选', models: [{ id: 'quick', name: '快速模型' }] }]
  ui.directory.update({ groups })
  const options = savedOptions
  assert.equal(ui.ctrl.saveOptions({ ...options, count: 4 }), false)
  ui.ctrl.toggleAuto()
  ui.state.update({ draft: '请把', draftRev: 13 })
  ui.app.tick(2500)
  assert.equal(ui.requests.length, 0)
  ui.app.tick(1200)
  const { scope } = ui.requests[0].payload
  assert.match(scope, /^[a-f0-9]{32}$/)
  const inline = { scope, count: 2, provider: 'p', model: 'm', terms: options.terms, stream: true }
  assert.deepEqual(ui.requests[0].payload, { ...inline, draft: '请把', mode: 'complete' })
  ui.ctrl.close()
  ui.state.update({ draft: '请把这段会议记录', draftRev: 14 })
  ui.app.tick(1200)
  assert.deepEqual(ui.requests[1].payload, { ...inline,
    draft: '请把这段会议记录', mode: 'both', rules: options.rules })
  const manual = ui.ctrl.run()
  assert.deepEqual(ui.requests[2].payload, { scope, draft: '请把这段会议记录',
    provider: 'p', model: 'm', rules: options.rules, terms: options.terms })
  ui.requests[2].finish('请整理会议记录')
  await manual
  const other = ui.app.mount('b')
  const pending = other.ctrl.run()
  assert.notEqual(ui.requests[3].payload.scope, scope)
  ui.requests[3].finish('请整理会议记录')
  await pending
  ui.state.update({ draft: '', draftRev: 15 })
  ui.ctrl.setNodes([user('工作计划')])
  assert.ok(ui.press())
  assert.deepEqual(ui.requests[4].payload, { ...inline, draft: '', mode: 'next', history: [{ role: 'user', text: '工作计划' }] })
  ui.ctrl.close()
  ui.directory.update({ groups: [] })
  assert.ok(ui.press())
  assert.equal(ui.requests.length, 6)
  assert.deepEqual(ui.requests[5].payload, ui.requests[4].payload)
  const reopened = desktop(ui.app.storage).mount()
  assert.deepEqual(structuredClone(reopened.ctrl.get().options), options)
})

test('读取和跨窗口同步旧偏好只保留候选数、延迟、规则和术语，保存不再写入指定模型', () => {
  const prefs = new Map([[optionsKey, legacyOptions('previous', 'obsolete')]])
  const ui = composer('', [], prefs)
  assert.deepEqual(structuredClone(ui.ctrl.get().options), savedOptions)
  const updated = { ...savedOptions, count: 1, route: ['bad'] }
  prefs.set(optionsKey, JSON.stringify(updated))
  ui.app.sync(optionsKey)
  assert.deepEqual(structuredClone(ui.ctrl.get().options), { ...savedOptions, count: 1 })
  assert.ok(ui.ctrl.saveOptions({ ...updated, delay: 4000 }))
  assert.deepEqual(JSON.parse(prefs.get(optionsKey)), { ...savedOptions, count: 1, delay: 4000 })
})

test('回答后联想、空框 Tab 和短句续写在同名模型跨渠道切换时都跟随会话', async () => {
  const model = 'shared'
  const prefs = new Map([[optionsKey, legacyOptions('deepseek-official', model)], ['dsh-prompt-assist.autoPreview.v1', 'true']])
  const ui = composer('', [], prefs)
  const providers = ['deepseek-account', 'deepseek-official', 'opencode', 'opencode-go', 'local']
  const groups = providers.map(id => ({ id, models: [{ id: model }] }))
  let rev = 12
  for (const provider of providers) {
    ui.directory.update({ groups, current: { provider, model } })
    ui.state.update({ draft: '', draftRev: ++rev })
    ui.ctrl.setNodes([user('记录')], true)
    ui.ctrl.setNodes([user('记录'), assistant('记录已整理' + rev)], false)
    ui.app.tick(400)
    const auto = ui.requests.at(-1)
    assert.equal(auto.payload.mode, 'next')
    assert.equal(auto.payload.stream, false)
    auto.reply({ status: 'keep', suffix: '请列出待办。' })
    await flush()
    assert.equal(ghostText(ui), '请列出待办。')
    ui.ctrl.close()
    assert.ok(ui.press())
    const manual = ui.requests.at(-1)
    assert.equal(manual.payload.mode, 'next')
    assert.equal(manual.payload.stream, true)
    ui.state.update({ draft: '继续', draftRev: ++rev })
    ui.app.tick(savedOptions.delay)
    const short = ui.requests.at(-1)
    assert.equal(short.payload.mode, 'complete')
    for (const { payload } of [auto, manual, short]) {
      assert.equal(payload.provider, provider)
      assert.equal(payload.model, model)
      assert.equal(payload.scope, auto.payload.scope)
    }
  }
  assert.equal(ui.requests.length, 3 * providers.length)
})

test('同一模型换密钥后清除灰字和旧续写，忽略迟到响应并用新标识联想', async () => {
  const ui = autoComposer()
  ui.app.tick(400)
  ui.requests[0].reply({ status: 'keep', suffix: '旧账号的建议' })
  await flush()
  assert.equal(ghostText(ui), '旧账号的建议')
  ui.directory.update({ status: 'loading', routable: null })
  assert.equal(ghostText(ui), null)
  assert.equal(ui.press(), false)
  ui.directory.update({ status: 'ready', routable: true })
  assert.ok(ui.press())
  assert.notEqual(ui.requests[0].payload.scope, ui.requests[1].payload.scope)
  ui.state.update({ draft: '继续', draftRev: 13 })
  ui.app.tick()
  const old = ui.requests.at(-1)
  assert.equal(old.payload.mode, 'complete')
  ui.directory.update({ status: 'loading', routable: null })
  assert.ok(old.signal.aborted)
  ui.directory.update({ status: 'ready', routable: true })
  ui.state.update({ draft: '继续', draftRev: 14 })
  ui.app.tick()
  const fresh = ui.requests.at(-1)
  assert.notEqual(fresh.payload.scope, old.payload.scope)
  fresh.reply({ status: 'keep', suffix: '新续写' })
  await flush()
  old.reply({ status: 'keep', suffix: '旧续写' })
  await flush()
  assert.equal(ghostText(ui), '新续写')
})

test('同名模型切换官方账号、API、OpenCode 和本地，自动及手动优化只用本会话选择', async () => {
  const ui = autoComposer([], '请整理会议记录')
  const model = 'shared'
  const providers = ['deepseek-account', 'deepseek-official', 'opencode', 'opencode-go', 'local-profile']
  const groups = providers.map(id => ({ id, models: [{ id: model }] }))
  ui.directory.update({ groups })
  const other = ui.app.mount('other', '请整理会议记录')
  let rev = 12
  for (const provider of providers) {
    const current = { provider, model }
    ui.directory.update({ status: 'selecting', pending: current })
    const attempt = ui.ctrl.run()
    assert.equal(ui.ctrl.get().status, 'switching')
    await attempt
    ui.directory.update({ status: 'ready', pending: null, current })
    ui.state.update({ draft: '请整理会议记录', draftRev: ++rev })
    ui.app.tick()
    const auto = ui.requests.at(-1)
    assert.equal(auto.payload.mode, 'both')
    assert.equal(auto.payload.provider, provider)
    assert.equal(auto.payload.model, model)
    const run = ui.ctrl.run()
    const manual = ui.requests.at(-1)
    assert.equal(manual.payload.provider, provider)
    assert.equal(manual.payload.model, model)
    assert.ok(auto.signal.aborted)
    manual.finish('请整理本次会议记录。')
    await run
    assert.equal(ui.ctrl.get().status, 'ready')
    assert.equal(ui.ctrl.get().routeLabel, model + ' · ' + provider)
  }
  assert.equal(ui.requests.length, 2 * providers.length)
  const run = other.ctrl.run()
  assert.equal(ui.requests.at(-1).payload.provider, 'p')
  ui.requests.at(-1).finish('按主题整理记录。')
  await run
})

test('更换密钥刷新目录时丢弃旧建议，同模型同草稿也不复用旧账号的标识', async () => {
  const ui = composer('请整理会议记录')
  const current = { provider: 'opencode-go', model: 'shared' }
  ui.directory.update({ current })
  const old = ui.ctrl.run()
  ui.directory.update({ status: 'loading', routable: null })
  assert.ok(ui.requests[0].signal.aborted)
  await ui.ctrl.run()
  assert.equal(ui.requests.length, 1)
  ui.directory.update({ status: 'ready', routable: true })
  const fresh = ui.ctrl.run()
  assert.notEqual(ui.requests[0].payload.scope, ui.requests[1].payload.scope)
  ui.requests[1].finish('新账号的结果')
  await fresh
  ui.requests[0].finish('旧账号的结果')
  await old
  assert.equal(ui.ctrl.get().text, '新账号的结果')
  ui.directory.update({ status: 'error', routable: true })
  const blocked = ui.ctrl.run()
  assert.equal(ui.requests.length, 2)
  await blocked
  assert.equal(ui.ctrl.get().status, 'unavailable')
})

test('选择失败或切换中时，不用旧目录中的固定预测模型发送草稿或上下文', async () => {
  const ui = composer('', [], new Map([[optionsKey, legacyOptions('fixed', 'old')]]))
  const groups = [{ id: 'fixed', models: [{ id: 'old' }] }]
  ui.directory.update({ groups })
  for (const status of ['loading', 'selecting', 'error']) {
    ui.directory.update({ status, pending: status === 'selecting' ? { provider: 'local', model: 'new' } : null })
    const call = ui.ctrl.run(false, [{ role: 'user', text: '测试' }])
    assert.equal(ui.requests.length, 0, status)
    await call
    assert.equal(ui.ctrl.get().status, status === 'error' ? 'unavailable' : 'switching')
  }
  assert.equal(ui.requests.length, 0)
})

test('切换失败后立即更新提示，不会显示仍在切换或改用之前的模型', async () => {
  const ui = mount()
  ui.directory.update({ status: 'selecting', pending: { provider: 'local', model: 'new' } })
  const call = ui.ctrl.run()
  assert.equal(ui.ctrl.get().status, 'switching')
  await call
  ui.directory.update({ status: 'error', pending: null })
  assert.equal(ui.ctrl.get().status, 'unavailable')
  assert.equal(ui.requests.length, 0)
})

test('学习默认关闭，主动开启后仅记录聚合数值，采纳三次才使用偏好，清空即失效', async () => {
  const ui = composer()
  const profileKey = 'dsh-prompt-assist.counts.v1'
  const ask = async () => {
    assert.ok(ui.press())
    const request = ui.requests.at(-1)
    request.reply({ status: 'keep', suffix: '请列出蓝图中的待办事项。' })
    await flush()
    return request.payload
  }
  await ask()
  assert.ok(ui.press())
  assert.equal(ui.app.storage.has(profileKey), false)
  ui.ctrl.toggleLearn()
  assert.equal(ui.ctrl.get().learn, true)
  await ask()
  assert.ok(ui.press('Escape'))
  assert.equal(ui.ctrl.get().profile.accepted, 0)
  for (let n = 1; n <= 3; n++) {
    assert.equal((await ask()).style, undefined)
    assert.ok(ui.press())
    assert.equal(ui.ctrl.get().profile.accepted, n)
  }
  const totals = { shown: 4, accepted: 3, polite: 3, short: 3, full: 3, tab: 3, revised: 0 }
  assert.deepEqual(JSON.parse(ui.app.storage.get(profileKey)), totals)
  assert.deepEqual([...ui.app.storage.keys()].sort(), [profileKey, 'dsh-prompt-assist.learning.v1'])
  assert.deepEqual({ ...desktop(ui.app.storage).mount().ctrl.get().profile }, totals)
  assert.ok(ui.press())
  const trained = ui.requests.at(-1)
  assert.deepEqual(trained.payload.style, { tone: 'polite', length: 'short', punctuation: 'full' })
  assert.equal(trained.payload.profile, undefined)
  assert.equal(trained.payload.accepted, undefined)
  trained.reply({ status: 'keep', suffix: '整理待办', candidates: ['整理待办', '请整理待办。'] })
  await flush()
  assert.equal(ghostText(ui), '请整理待办。')
  ui.ctrl.close()
  ui.ctrl.toggleLearn()
  const before = ui.app.storage.get(profileKey)
  assert.equal((await ask()).style, undefined)
  assert.ok(ui.press())
  assert.equal(ui.app.storage.get(profileKey), before)
  ui.ctrl.toggleLearn()
  ui.ctrl.clearProfile()
  assert.ok(Object.values(JSON.parse(ui.app.storage.get(profileKey))).every(x => x === 0))
  assert.equal((await ask()).style, undefined)
})

// Render the registered dock with a small React double. Inspect the actual
// text nodes and invoke the same button handlers used by the desktop client.
function readPreview(ui) {
  const root = ui.preview(ui.actions)
  function elements(node) {
    return node?.children ? [node, ...node.children.flatMap(elements)] : []
  }
  const all = elements(root)
  const body = all.find(node => node.props.role === 'status')
  const text = node => typeof node === 'string' ? node : node.children.map(text).join('')
  const click = label => {
    const button = all.find(node => node.type === 'button' && text(node) === label)
    assert.ok(button, '缺少按钮 ' + label)
    button.props.onClick()
  }
  return { body: text(body), parts: elements(body).slice(1), click }
}

const typeDraft = (ui, draft) => ui.state.update({ draft, draftRev: ui.state.getSnapshot().draftRev + 1 })
const selectRange = (ui, start, end) => {
  ui.actions.captureInsertion = () => ({ start, end, draftRev: ui.state.getSnapshot().draftRev })
  ui.handlers.get('pointerup')()
}
async function offer(ui, draft, suffix, extra = {}) {
  typeDraft(ui, draft)
  const index = ui.requests.length
  ui.app.tick()
  const request = ui.requests[index]
  assert.ok(request, '本次停笔应有预览请求')
  request.reply({ status: 'keep', suffix, ...extra })
  await flush()
  return request
}

test('跟打仅复用已校验的剩余灰字，不复用改写、增加请求或重复计入曝光', async () => {
  const ui = autoComposer([])
  const draft = '请把会议记录'
  ui.ctrl.toggleLearn()
  await offer(ui, draft, '整理成待办清单。', { status: 'ready', rewrite: '请梳理会议记录。', intent: '整理' })
  assert.equal(ui.ctrl.get().status, 'ready')
  for (const typed of ['整', '整理成']) {
    typeDraft(ui, draft + typed)
    assert.equal(ghostText(ui), '整理成待办清单。'.slice(typed.length))
    assert.equal(ui.ctrl.get().status, 'ghost')
    assert.equal(ui.ctrl.get().text, undefined)
    ui.app.tick()
  }
  assert.equal(ui.ctrl.get().profile.shown, 1)
  assert.equal(ui.requests.length, 1)
  assert.ok(ui.press())
  assert.deepEqual(ui.insertions, [{ text: '待办清单。', start: draft.length + 3, end: draft.length + 3, draftRev: 15 }])
  assert.equal(ui.ctrl.get().profile.accepted, 1)
  assert.equal(ui.press('Enter'), false)
})

test('空框候选跟打后优先保留已选项，剔除不匹配项，可继续切换或完全打完', async () => {
  const ui = autoComposer()
  ui.app.tick(400)
  const candidates = ['请归纳结论。', '请归纳依据。', '列出问题。']
  ui.requests[0].reply({ status: 'keep', suffix: candidates[0], candidates })
  await flush()
  ui.press('ArrowDown', { altKey: true })
  typeDraft(ui, '请归')
  assert.equal(ghostText(ui), '纳依据。')
  assert.equal(ui.ctrl.get().candidates.length, 2)
  assert.equal(ui.press('ArrowDown', { altKey: true }), true)
  assert.equal(ghostText(ui), '纳结论。')
  typeDraft(ui, candidates[0])
  ui.app.tick()
  assert.equal(ui.requests.length, 1)
  assert.equal(ghostText(ui), null)
  assert.equal(ui.press(), false)
})

test('跟打偏离、回删、中间编辑、移动光标和切换账号均不能采纳旧候选', async () => {
  for (const change of [
    ui => typeDraft(ui, '请把改'),
    ui => typeDraft(ui, '请'),
    ui => typeDraft(ui, '请再把'),
    ui => { selectRange(ui, 0, 1); typeDraft(ui, '请把会') },
    ui => ui.state.update({ draft: '请把会', draftRev: 14, attachmentIds: ['a'] }),
    ui => ui.directory.update({ status: 'loading' }),
  ]) {
    const ui = autoComposer([])
    await offer(ui, '请把', '会议记录整理好。')
    change(ui)
    assert.equal(ghostText(ui), null)
    assert.equal(ui.press(), false)
    assert.equal(ui.insertions.length, 0)
  }
})

test('手动空框预测与中文输入法组词后仍可跟打，拼音中间态不请求也不写入', async () => {
  const ui = composer()
  assert.ok(ui.press())
  ui.requests[0].reply({ status: 'keep', suffix: '整理会议记录。' })
  await flush()
  ui.attributes.set('data-composer-composing', '')
  ui.handlers.get('compositionstart')()
  typeDraft(ui, 'zheng')
  ui.app.tick()
  assert.equal(ghostText(ui), null)
  assert.equal(ui.press(), false)
  typeDraft(ui, '整')
  ui.handlers.get('compositionend')()
  ui.attributes.delete('data-composer-composing')
  ui.app.tick(0)
  assert.equal(ghostText(ui), '理会议记录。')
  assert.equal(ui.requests.length, 1)
  assert.ok(ui.press())
  assert.deepEqual(ui.insertions, [{ text: '理会议记录。', start: 1, end: 1, draftRev: 14 }])
})

test('只向模型发送选区，不携带周边文本、会话、记忆，保留换行及空格且按原修订号替换', async () => {
  const ui = composer('另一个段落🙂\n  简单讲讲影响。 \n末尾保持原样')
  ui.ctrl.saveMemory({ source: 'demo', user: true, project: true })
  const draft = ui.state.getSnapshot().draft
  const start = draft.indexOf('简单')
  selectRange(ui, start - 2, start + 9)
  const pending = ui.ctrl.run()
  const { payload } = ui.requests[0]
  assert.equal(payload.draft, '简单讲讲影响。')
  assert.equal(payload.selection, true)
  assert.equal(payload.history, undefined)
  assert.equal(payload.memory, undefined)
  assert.doesNotMatch(JSON.stringify(payload), /另一个段落|末尾保持原样/)
  ui.requests[0].finish('用通俗语言说明影响。')
  await pending
  const preview = readPreview(ui)
  assert.equal(preview.body, '用通俗语言说明影响。')
  preview.click('查看差异')
  assert.equal(readPreview(ui).body.includes('末尾保持原样'), false)
  readPreview(ui).click('替换选区')
  assert.deepEqual(ui.insertions, [{ start, end: start + 7, text: '用通俗语言说明影响。', draftRev: 12 }])
})

test('选区单独补一句只应用经过校验的分支，原文被编辑后不再写入', async () => {
  for (const stale of [false, true]) {
    const ui = composer('前文。说说哪里变了。后文。')
    selectRange(ui, 3, 10)
    const pending = ui.ctrl.run()
    ui.requests[0].reply({ status: 'ready', intent: '润色', rewrite: '概括主要变化。', expanded: '说说哪里变了。合并重复内容。' })
    await pending
    const preview = readPreview(ui)
    if (stale) typeDraft(ui, '其他内容')
    preview.click('只补一句')
    assert.deepEqual(ui.insertions, stale ? [] : [{ start: 3, end: 10, text: '说说哪里变了。合并重复内容。', draftRev: 12 }])
  }
})

test('无效选区不得退回整稿，自动预览也不能上传所选内容或后台草稿', async () => {
  for (const [start, end] of [[0, 2], [-1, 1], [3, 4], [2, 100], [6, 7]]) {
    const ui = autoComposer([])
    ui.ctrl.saveOptions({ ...ui.ctrl.get().options, terms: ['DSH'] })
    typeDraft(ui, '  🙂 DSH 其他内容')
    selectRange(ui, start, end)
    ui.app.tick()
    assert.equal(ui.requests.length, 0)
    const pending = ui.ctrl.run()
    assert.equal(ui.requests.length, 0, String(start))
    await pending
  }
  const ui = autoComposer([])
  typeDraft(ui, '只在前台显示这条建议')
  ui.app.document.activeElement = null
  ui.app.tick()
  assert.equal(ui.requests.length, 0)
})

test('发现职责对调时不会直接写入，点恢复后仍需人工采用，选区以外保持不变', async () => {
  const original = '张三负责设计，李四负责测试。'
  const repaired = '由张三负责设计，李四负责测试。'
  const ui = composer('之前。' + original + '之后。')
  selectRange(ui, 3, 3 + original.length)
  const pending = ui.ctrl.run()
  ui.requests[0].reply({ status: 'changed', review: {
    kind: 'assignment', changes: [{ key: '张三', before: '设计', after: '测试' }], repaired,
  } })
  await pending
  assert.equal(ui.ctrl.get().status, 'changed')
  ui.ctrl.adopt(ui.actions)
  assert.equal(ui.insertions.length, 0)
  readPreview(ui).click('恢复原分工')
  assert.equal(readPreview(ui).body, repaired)
  assert.equal(ui.insertions.length, 0)
  readPreview(ui).click('替换选区')
  assert.deepEqual(ui.insertions, [{ start: 3, end: 3 + original.length, text: repaired, draftRev: 12 }])
  assert.equal(ui.requests.length, 1)
})

test('手动核对只显示数量对照，关闭或尝试采用都不写入草稿', async () => {
  const ui = composer('请列出 3 项。')
  const pending = ui.ctrl.run()
  ui.requests[0].reply({ status: 'changed', review: { kind: 'quantity', counts: { before: '3项', after: '4项' } } })
  await pending
  const preview = readPreview(ui)
  assert.match(preview.body, /已保留原文.*核对项.*原文.*改写.*3项.*4项/)
  ui.ctrl.adopt(ui.actions)
  preview.click('保留原文')
  assert.equal(ui.insertions.length, 0)
  assert.equal(ui.requests.length, 1)
})

test('同数不同分配时只展示分配范围，不能采用、恢复分工或改动选区', async () => {
  const draft = '之前。周五前交 3 项。之后。'
  const ui = composer(draft)
  selectRange(ui, 3, draft.length - 3)
  const pending = ui.ctrl.run()
  ui.requests[0].reply({ status: 'changed', review: { kind: 'quantity',
    changes: [{ key: '分配范围', before: '3项', after: '各3项' }] } })
  await pending
  const preview = readPreview(ui)
  assert.match(preview.body, /已保留原文.*分配范围.*3项.*各3项/)
  assert.throws(() => preview.click('替换选区'), /缺少按钮/)
  assert.throws(() => preview.click('恢复原分工'), /缺少按钮/)
  ui.ctrl.adopt(ui.actions)
  preview.click('保留原文')
  assert.equal(ui.insertions.length, 0)
  assert.equal(ui.requests.length, 1)
})

test('明确拒绝两次后只续写，三次暂停，手动优化及采用即时恢复，其他会话不受影响', async () => {
  const ui = autoComposer([])
  const other = ui.app.mount('b', '')
  const { storage } = ui.app
  await offer(ui, '整理会议记录内容', '中的要点。')
  ui.press('Escape')
  await offer(ui, '整理本次会议的记录', null, { status: 'ready', rewrite: '请整理本次会议记录。', intent: '整理' })
  readPreview(ui).click('保留原文')
  assert.equal(ui.ctrl.get().quiet, 'tail')
  const next = await offer(ui, '归纳今天的讨论结果', '中的疑问。')
  assert.equal(next.payload.mode, 'complete')
  ui.press('Escape')
  assert.equal(ui.ctrl.get().quiet, 'paused')
  typeDraft(ui, '请检查这条记录')
  ui.app.tick()
  assert.equal(ui.requests.length, 3)
  typeDraft(other, '隔离的会话使用原设置')
  ui.app.tick()
  assert.equal(ui.requests.length, 4)
  const job = ui.ctrl.run()
  ui.requests[4].finish('请复核本条记录。')
  await job
  readPreview(ui).click('采用')
  assert.equal(ui.ctrl.get().quiet, 'normal')
  assert.equal(storage.size, 1)
  assert.equal((await offer(ui, '整理本次会议纪要', '中的建议。')).payload.mode, 'both')
})

test('普通编辑、失焦和手动放弃不降频，关闭智能降频后恢复常规请求', async () => {
  const ui = autoComposer([])
  for (let i = 0; i < 3; i++) {
    await offer(ui, '请梳理讨论要点' + i, '的内容。')
    ui.handlers.get('blur')()
    const manual = ui.ctrl.run()
    ui.requests.at(-1).finish('请总结。')
    await manual
    readPreview(ui).click('保留原文')
  }
  assert.equal(ui.ctrl.get().quiet, 'normal')
  ui.ctrl.toggleAdaptive()
  assert.equal(ui.ctrl.get().adaptive, false)
  for (let i = 0; i < 3; i++) {
    const req = await offer(ui, '需要整理的会议纪要' + i, '的内容。')
    assert.equal(req.payload.mode, 'both')
    ui.press('Escape')
  }
  assert.equal(ui.ctrl.get().quiet, 'normal')
  assert.equal(desktop(ui.app.storage).mount().ctrl.get().adaptive, false)
})

test('短时降频会抑制空框预测，手动 Tab 可用，恢复与超时不补发旧请求', async () => {
  for (const stage of ['tail', 'paused', 'resume']) {
    const ui = autoComposer([])
    for (let i = 1; i <= (stage === 'tail' ? 2 : 3); i++) {
      await offer(ui, '整理讨论结果' + i, '的重点。')
      ui.press('Escape')
    }
    const size = ui.requests.length
    typeDraft(ui, '')
    ui.ctrl.setNodes([user('讨论内容'), assistant('讨论结束')])
    ui.app.tick(400)
    assert.equal(ui.requests.length, size)
    assert.equal(ui.press(), true)
    assert.equal(ui.requests.length, size + 1)
    ui.requests.at(-1).reply({ status: 'keep', suffix: '概括主要结论。' })
    await flush()
    ui.press('Escape')
    assert.equal(ui.ctrl.get().quiet, stage === 'tail' ? 'tail' : 'paused')
    if (stage === 'resume') ui.ctrl.resume()
    else ui.app.tick(stage === 'tail' ? 120000 : 300000)
    assert.equal(ui.ctrl.get().quiet, 'normal')
    ui.app.tick(400)
    ui.app.tick()
    assert.equal(ui.requests.length, size + 1)
    assert.equal((await offer(ui, '整理会议讨论结果', '的重点。')).payload.mode, 'both')
  }
})

test('浏览其他会话再回来保留本会话的临时降频，不写入偏好', async () => {
  const ui = autoComposer([])
  for (let i = 1; i <= 2; i++) {
    await offer(ui, '整理会议纪要' + i, '的重点。')
    ui.press('Escape')
  }
  ui.leave()
  const unmount = ui.ctrl.subscribe(() => {})
  assert.equal(ui.ctrl.get().quiet, 'tail')
  assert.equal(ui.app.storage.size, 1)
  unmount()
})

test('输入法组词期间移动焦点、切换模型或会话、关闭开关均不可恢复旧灰字', async () => {
  for (const change of [
    ui => ui.handlers.get('blur')(),
    ui => ui.directory.update({ current: { provider: 'p', model: 'new' } }),
    ui => ui.ctrl.setNodes([user('另一轮讨论')]),
    ui => { ui.ctrl.toggleTab(); ui.ctrl.toggleTab() },
    ui => { ui.ctrl.toggleAuto(); ui.ctrl.toggleAuto() },
  ]) {
    const ui = autoComposer([])
    await offer(ui, '请把记录', '整理好。')
    ui.handlers.get('compositionstart')()
    typeDraft(ui, '请把记录zheng')
    change(ui)
    typeDraft(ui, '请把记录整')
    ui.handlers.get('compositionend')()
    ui.app.tick(0)
    assert.equal(ghostText(ui), null)
    assert.equal(ui.press(), false)
    assert.equal(ui.insertions.length, 0)
  }
})

test('连续组词跨两个提交周期，取消组词或延迟撤销标记时仍只追加余文', async () => {
  const ui = autoComposer([])
  await offer(ui, '请把记录', '整理成清单。')
  const start = () => { ui.attributes.set('data-composer-composing', ''); ui.handlers.get('compositionstart')() }
  start()
  typeDraft(ui, '请把记录整')
  ui.handlers.get('compositionend')()
  start()
  typeDraft(ui, '请把记录整理')
  ui.handlers.get('compositionend')()
  ui.app.tick(0)
  assert.equal(ghostText(ui), null)
  ui.attributes.delete('data-composer-composing')
  ui.app.tick(16)
  assert.equal(ghostText(ui), '成清单。')
  start()
  typeDraft(ui, '请把记录整理cheng')
  typeDraft(ui, '请把记录整理')
  ui.handlers.get('compositionend')()
  ui.attributes.delete('data-composer-composing')
  ui.app.tick(0)
  assert.equal(ghostText(ui), '成清单。')
  assert.equal(ui.requests.length, 1)
})

test('撤销与重做由宿主处理，不重发旧草稿或重复联想，下次输入照常请求', async () => {
  for (const event of [
    { key: 'z', metaKey: true }, { key: 'Z', ctrlKey: true, shiftKey: true }, { key: 'y', ctrlKey: true },
    { inputType: 'historyUndo' }, { inputType: 'historyRedo' },
  ]) {
    const ui = autoComposer([])
    const prefix = '请把记录整理成'
    await offer(ui, '请把记录', '整理成待办清单。')
    typeDraft(ui, prefix)
    ui.actions.insertText = text => { typeDraft(ui, prefix + text); return true }
    assert.ok(ui.press())
    ui.handlers.get(event.inputType ? 'beforeinput' : 'captureKey')({ ...event, target: ui.editor })
    typeDraft(ui, prefix)
    ui.app.tick(0)
    ui.app.tick()
    assert.equal(ui.requests.length, 1)
    assert.equal(ghostText(ui), null)
    assert.equal(ui.ctrl.get().quiet, 'normal')
    await offer(ui, prefix + '单独的', '文档。')
    assert.equal(ui.requests.length, 2)
    ui.unbind()
    assert.equal(ui.handlers.size, 0)
  }
})

test('部分选句时保留右侧句号和换行，避免重复标点，短语不提供盲目补句', async () => {
  for (const [tail, detail] of [['。\n后文', true], ['，后面还有半句。', false]]) {
    const ui = composer('前文。说明变化' + tail)
    selectRange(ui, 3, 7)
    const job = ui.ctrl.run()
    ui.requests.at(-1).reply({ status: 'ready', intent: '说明', rewrite: '说明主要变化。', expanded: '说明变化。合并相近内容。' })
    await job
    assert.equal(readPreview(ui).body, '说明主要变化')
    assert.equal(ui.ctrl.get().expanded, detail ? '说明变化。合并相近内容' : undefined)
    readPreview(ui).click('替换选区')
    assert.deepEqual(ui.insertions, [{ text: '说明主要变化', start: 3, end: 7, draftRev: 12 }])
  }
})

test('改选其他位置即撤回旧选区，已关闭的按钮不能采纳后一次建议', async () => {
  for (const waiting of [true, false]) {
    const ui = composer('原段落。第二段。')
    selectRange(ui, 0, 4)
    const first = ui.ctrl.run()
    const req = ui.requests[0]
    let preview
    if (!waiting) {
      req.finish('原段落润色。')
      await first
      preview = readPreview(ui)
    }
    selectRange(ui, 4, 8)
    assert.equal(ui.ctrl.get().status, 'idle')
    if (waiting) {
      assert.ok(req.signal.aborted)
      req.finish('旧段落。')
      await first
    }
    const last = ui.ctrl.run()
    ui.requests.at(-1).finish('第二段润色。')
    await last
    preview?.click('替换选区')
    assert.equal(ui.insertions.length, 0)
    readPreview(ui).click('替换选区')
    assert.deepEqual(ui.insertions, [{ text: '第二段润色。', start: 4, end: 8, draftRev: 12 }])
  }
})

test('选区跨越字素、数字、术语、代码、引文和链接的边界时不发请求', async () => {
  for (const [original, part] of [
    ['👩‍💻工作', '👩'], ['10 个要点', '0 个要点'], ['“新标题”', '标题'],
    ['文本中含 \x60my_value\x60 。', 'my_'], ['看看 https://example.org/sample', 'example'],
    ['邮箱 demo@example.com', 'demo'], ['API Key：示例占位值', '示例占位值'],
    ['三条要求', '三'], ['请保留 C++', 'C+'],
  ]) {
    const ui = composer(original)
    ui.ctrl.saveOptions({ ...ui.ctrl.get().options, terms: ['C++'] })
    const start = original.indexOf(part)
    selectRange(ui, start, start + part.length)
    const pending = ui.ctrl.run()
    assert.equal(ui.requests.length, 0, original)
    await pending
  }
})

test('超长整稿中可优化短选区，模型看不到其余术语，草稿版本过期立即拒绝请求', async () => {
  const ui = composer('a'.repeat(5000) + '整理 DSH。')
  ui.ctrl.saveOptions({ ...ui.ctrl.get().options, terms: ['DSH', '其他受保护的词'] })
  selectRange(ui, 5000, 5007)
  const job = ui.ctrl.run()
  assert.deepEqual(ui.requests[0].payload.terms, ['DSH'])
  assert.equal(ui.requests[0].payload.draft, '整理 DSH。')
  ui.requests[0].finish('说明 DSH。')
  await job
  readPreview(ui).click('替换选区')
  assert.deepEqual(ui.insertions, [{ text: '说明 DSH。', start: 5000, end: 5007, draftRev: 12 }])
  const stale = composer('短句。')
  stale.actions.captureInsertion = () => ({ start: 0, end: 2, draftRev: 11 })
  await stale.ctrl.run()
  assert.equal(stale.requests.length, 0)
})

test('停笔优化未通过校验时静默收起临时灰字，主动优化仍提示保留原文并可重试', async () => {
  const ui = autoComposer([])
  const draft = '请按三个方向整理工作总结'
  ui.state.update({ draft, draftRev: 13 })
  ui.app.tick()
  assert.equal(ui.requests[0].payload.mode, 'both')
  const stream = ui.requests[0].stream()
  stream.enqueue(delta('的主要内容。'))
  await flush()
  assert.equal(ghostText(ui), '的主要内容。')
  stream.enqueue(done(null, { status: 'changed' }))
  stream.close()
  await flush()
  assert.equal(ui.ctrl.get().status, 'idle')
  assert.equal(ui.preview(ui.actions), null)
  assert.equal(ghostText(ui), null)
  assert.equal(ui.press(), false)
  assert.equal(ui.press('Enter'), false)

  const manual = ui.ctrl.run()
  ui.requests[1].reply({ status: 'changed' })
  await manual
  assert.match(readPreview(ui).body, /已保留原文.*重新优化/)
  const retry = ui.ctrl.run()
  assert.equal(ui.requests[2].payload.draft, draft)
  ui.requests[2].finish('请将工作总结按三个方向归纳整理。')
  await retry
  assert.equal(readPreview(ui).body, '请将工作总结按三个方向归纳整理。')
  assert.deepEqual(ui.insertions, [])
})

test('官方模型登录、限流、额度和网络等错误说明可操作，草稿不变且不会自动切换模型', async () => {
  for (const [status, expected] of [
    ['credential', /登录/], ['forbidden', /权限/], ['quota', /额度/], ['rate', /频繁/],
    ['unsupported', /更换模型|重新选择/], ['upgrade', /更新 DSH/], ['network', /网络/],
  ]) {
    const original = '请按分工整理会议纪要。'
    const ui = composer(original)
    ui.directory.update({ current: { provider: 'deepseek-account', model: 'deepseek-flash' } })
    const pending = ui.ctrl.run()
    ui.requests[0].reply({ status, message: 'private detail' }, 503)
    await pending
    assert.match(readPreview(ui).body, expected, status)
    assert.doesNotMatch(readPreview(ui).body, /private detail/)
    assert.equal(ui.requests.length, 1)
    assert.equal(ui.state.getSnapshot().draft, original)
    assert.deepEqual(ui.insertions, [])
  }
})

test('在线续写流在显示部分灰字后报错，撤下候选且不能用 Tab 采纳', async () => {
  const ui = autoComposer([], '请帮我写一')
  ui.directory.update({ current: { provider: 'deepseek-official', model: 'deepseek-flash' } })
  ui.state.update({ draft: '请帮我把', draftRev: 13 })
  ui.app.tick()
  const stream = ui.requests[0].stream()
  stream.enqueue(delta('会议记录整'))
  await flush()
  assert.equal(ghostText(ui), '会议记录整')
  stream.enqueue(frame({ type: 'done', status: 'rate', message: 'private detail' }))
  stream.close()
  await flush()
  assert.equal(ghostText(ui), null)
  assert.equal(ui.press(), false)
  assert.match(readPreview(ui).body, /频繁/)
  assert.doesNotMatch(readPreview(ui).body, /private detail/)
  assert.equal(ui.state.getSnapshot().draft, '请帮我把')
  assert.equal(ui.requests.length, 1)
  assert.deepEqual(ui.insertions, [])
})

test('关闭续写后自动优化也静默保留原文，模型错误仍可见', async () => {
  const ui = autoComposer([])
  ui.ctrl.toggleTab()
  ui.state.update({ draft: '请帮忙整理上周的工作', draftRev: 13 })
  ui.app.tick()
  assert.equal(ui.requests[0].payload.mode, undefined)
  ui.requests[0].reply({ status: 'changed' })
  await flush()
  assert.equal(ui.preview(ui.actions), null)
  ui.state.update({ draft: '请帮忙整理上周的工作安排', draftRev: 14 })
  ui.app.tick()
  ui.requests[1].reply({ status: 'model' })
  await flush()
  assert.match(readPreview(ui).body, /模型调用失败/)
  assert.deepEqual(ui.insertions, [])
})

for (const [style, result, titles] of [
  ['一句话', '请从会议记录中提炼结论与下周安排。', 0],
  ['自然段', '请梳理会议已达成的共识。\n\n再按主题整理下周安排，保留原有的负责人和时间。', 0],
  ['按任务拟定的标题', '【结论】\n归纳会议共识。\n\n【下周安排】\n按负责人整理后续工作。', 2],
  ['三段式', '【任务目标】\n整理会议记录。\n\n【处理方法】\n区分结论和待办。\n\n【交付要求】\n- 列出结论。\n- 列出下周安排。', 3],
]) test(style + '先预览完整成稿，切换差异不改草稿，采用时原样写入正文', async () => {
  const original = '请把会议记录整理一下，列出结论和下周安排。'
  const ui = composer(original)
  const run = ui.ctrl.run()
  ui.requests[0].finish(result)
  await run
  const clean = readPreview(ui)
  assert.equal(clean.body, result)
  assert.deepEqual(clean.parts.map(node => node.type), Array(titles).fill('strong'))
  clean.click('查看差异')
  const comparison = readPreview(ui)
  const without = tag => comparison.parts.filter(node => node.type !== tag).map(node => node.children.join('')).join('')
  assert.equal(without('ins'), original)
  assert.equal(without('del'), result)
  comparison.click('查看成稿')
  assert.equal(readPreview(ui).body, result)
  assert.deepEqual(ui.insertions, [])
  assert.equal(ui.requests.length, 1)
  readPreview(ui).click('采用')
  assert.deepEqual(ui.insertions, [{ text: result, start: 0, end: original.length, draftRev: 12 }])
  assert.equal(ui.preview(ui.actions), null)
})

test('同一原文再次优化仍从净稿开始，英文标题和换行保留，差异模式也可保留原文', async () => {
  const ui = composer('Summarize the notes.')
  const result = '[Task]\r\nSummarize the notes.\r\n\r\n[Approach]\r\nPreserve [names] and <tags>.\r\n\r\n[Deliverable]\r\nKey points.'
  for (let i = 0; i < 2; i++) {
    const run = ui.ctrl.run()
    ui.requests[i].finish(result)
    await run
    const clean = readPreview(ui)
    assert.equal(clean.body, result)
    assert.deepEqual(clean.parts.map(node => node.children.join('')), ['[Task]', '[Approach]', '[Deliverable]'])
    clean.click('查看差异')
  }
  readPreview(ui).click('保留原文')
  assert.deepEqual(ui.insertions, [])
  assert.equal(ui.preview(ui.actions), null)
})

test('同时返回续写和优化时先显示成稿，差异视图采用全文不会附加灰字', async () => {
  const original = '请整理昨天的会议记录'
  const result = '【任务目标】\n整理昨天的会议记录。\n\n【处理方法】\n按主题归纳。\n\n【交付要求】\n列出讨论要点。'
  const ui = autoComposer([])
  ui.state.update({ draft: original, draftRev: 13 })
  ui.app.tick()
  assert.equal(ui.requests[0].payload.mode, 'both')
  ui.requests[0].reply({ status: 'ready', rewrite: result, intent: '整理', suffix: '里的待办事项。' })
  await flush()
  assert.equal(readPreview(ui).body, result)
  assert.equal(ghostText(ui), '里的待办事项。')
  ui.handlers.get('blur')()
  readPreview(ui).click('查看差异')
  readPreview(ui).click('采用')
  assert.deepEqual(ui.insertions, [{ text: result, start: 0, end: original.length, draftRev: 13 }])
})

test('学习只把成功写回的全文优化计入采纳，保留或写入失败不计', async () => {
  const ui = composer('重复的草稿内容')
  ui.ctrl.toggleLearn()
  for (const result of ['keep', 'stale', 'adopt']) {
    const run = ui.ctrl.run()
    ui.requests.at(-1).finish('请整理草稿。')
    await run
    if (result === 'keep') ui.ctrl.close()
    else ui.ctrl.adopt({ insertText: () => result === 'adopt' })
  }
  assert.deepEqual({ ...ui.ctrl.get().profile },
    { shown: 3, accepted: 1, polite: 1, short: 1, full: 1, tab: 0, revised: 1 })
})

test('在设置里开启自动预览不会提交已有草稿，返回输入框继续编辑后才发起请求', () => {
  const ui = composer('这条草稿还没有编辑过')
  ui.ctrl.settings()
  ui.ctrl.toggleAuto()
  ui.app.tick()
  assert.equal(ui.requests.length, 0)
  assert.equal(ui.ctrl.get().status, 'setup')
  ui.ctrl.close()
  ui.app.tick()
  assert.equal(ui.requests.length, 0)
  ui.state.update({ draft: '这是之后编辑的内容', draftRev: 13 })
  ui.app.tick()
  assert.equal(ui.requests.length, 1)
  assert.equal(ui.requests[0].payload.draft, '这是之后编辑的内容')
})

// Test the exact function loaded by the DSH client without publishing a new
// runtime export or requiring a second implementation of the diff algorithm.
function loadDiff() {
  const window = { __ModuleLoader__: { load({ factory }) { factory(() => ({})) } } }
  runInNewContext(source.replace('const React =', 'window.__diffParts = diffParts; const React ='), {
    URL, window, document: { baseURI: 'https://local.invalid/' },
  })
  return (before, after) => structuredClone(window.__diffParts(before, after))
}

test('改写差异支持空串、纯插入、纯删除和相同文本', () => {
  const diff = loadDiff()
  assert.deepEqual(diff('', ''), [])
  assert.deepEqual(diff('', '新内容'), [{ tag: 'ins', text: '新内容' }])
  assert.deepEqual(diff('旧内容', ''), [{ tag: 'del', text: '旧内容' }])
  assert.deepEqual(diff('不变', '不变'), [{ tag: 'span', text: '不变' }])
})

test('改写差异不拆分同一高代理项开头的两个不同 emoji', () => {
  const diff = loadDiff()
  assert.deepEqual(diff('标记😀事项', '标记😃事项'), [
    { tag: 'span', text: '标记' }, { tag: 'del', text: '😀' },
    { tag: 'ins', text: '😃' }, { tag: 'span', text: '事项' },
  ])
})

test('短文本差异保留中间公共片段，按增删投影可还原原稿和改写', () => {
  const diff = loadDiff()
  const before = '甲会议记录乙\n整理摘要丙'
  const after = '丁会议记录戊\n整理摘要己'
  const parts = diff(before, after)
  assert.deepEqual(parts.filter(p => p.tag === 'span').map(p => p.text), ['会议记录', '\n整理摘要'])
  assert.equal(parts.filter(p => p.tag !== 'ins').map(p => p.text).join(''), before)
  assert.equal(parts.filter(p => p.tag !== 'del').map(p => p.text).join(''), after)
})

test('大段替换退化为整块差异，保留共同首尾与所有内容', () => {
  const diff = loadDiff()
  const a = '甲'.repeat(1750) + '中间' + '乙'.repeat(1750)
  const b = '丙'.repeat(1750) + '中间' + '丁'.repeat(1750)
  assert.deepEqual(diff('前' + a + '后', '前' + b + '后'), [
    { tag: 'span', text: '前' }, { tag: 'del', text: a },
    { tag: 'ins', text: b }, { tag: 'span', text: '后' },
  ])
})

test('记忆按来源独立授权，只向宿主提供会话标识和开关，关闭上下文时不再请求', async () => {
  const ui = desktop()
  const a = ui.mount('session-a')
  const b = ui.mount('session-b')
  assert.equal(a.ctrl.get().memory.user, false)
  assert.equal(a.ctrl.get().memory.project, false)
  assert.equal(a.ctrl.get().memory.sync, false)
  const permission = { source: 'demo', user: true, project: false, sync: true }
  a.ctrl.saveMemory({ ...permission, cwd: '/example', entries: [{ text: '不会保存' }] })
  assert.deepEqual({ ...b.ctrl.get().memory }, permission)
  assert.deepEqual(JSON.parse(ui.storage.get('dsh-prompt-assist.memory.v1')), permission)
  const first = b.ctrl.run()
  assert.deepEqual(b.requests[0].payload.memory, { sessionId: 'session-b', source: 'demo', user: true, project: false })
  a.ctrl.saveMemory({ ...permission, user: false, project: true })
  assert.equal(b.ctrl.get().memory.sync, false)
  assert.equal(b.requests[0].signal.aborted, true)
  b.requests[0].finish('过期改写')
  await first
  assert.notEqual(b.ctrl.get().status, 'ready')
  assert.equal(desktop(ui.storage).mount().ctrl.get().memory.project, true)
  b.ctrl.toggleContext()
  const second = b.ctrl.run()
  assert.equal(b.requests[1].payload.memory, undefined)
  b.requests[1].finish('无记忆')
  await second
  assert.equal(b.ctrl.get().text, '无记忆')
})

test('关闭最后一个读取开关后清除来源标识和同步授权，重启时仍关闭', () => {
  const ui = desktop()
  const { ctrl } = ui.mount()
  const settings = { source: 'demo', user: true, project: false, sync: true }
  ctrl.saveMemory(settings)
  ctrl.saveMemory({ ...settings, user: false })
  const off = { source: '', user: false, project: false, sync: false }
  assert.deepEqual(JSON.parse(ui.storage.get('dsh-prompt-assist.memory.v1')), off)
  assert.deepEqual({ ...desktop(ui.storage).mount().ctrl.get().memory }, off)
})

test('记忆设置损坏、授权类型不符合约定或没有来源时默认不读取', () => {
  for (const raw of ['{', 'null', '{"source":"demo","user":"true"}', '{"user":true}', '{"source":"../else","user":true}']) {
    const ui = desktop(new Map([['dsh-prompt-assist.memory.v1', raw]])).mount()
    ui.ctrl.run()
    assert.equal(ui.requests[0].payload.memory, undefined)
    ui.requests[0].finish('不受影响')
  }
})
