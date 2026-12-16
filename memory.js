// Optional host feature. Only the host resolves a session's directory. No
// credentials, private files, raw drafts or chat messages go to a provider.
import { randomUUID } from 'node:crypto'
import { isAbsolute } from 'node:path'
import { createAutoMemory } from './auto-memory.js'
import { cleanMemories } from './policy.js'

const styleKey = 'dsh-prompt-assist-style'
const styleTitle = '提示词输入偏好'
const marker = 'DSH Prompt Assist · style/v1'
const names = {
  tone: { polite: '礼貌', direct: '直接' },
  length: { short: '简短', normal: '常规篇幅' },
  punctuation: { full: '保留句末标点', plain: '省略句末标点' },
}
function makeStyle(style, date) {
  if (!style || typeof style !== 'object' || Array.isArray(style)) return
  const selected = []
  for (const [field, options] of Object.entries(names)) {
    if (!Object.hasOwn(style, field)) continue
    if (typeof style[field] !== 'string' || !Object.hasOwn(options, style[field])) return
    selected.push(options[style[field]])
  }
  if (!selected.length || selected.length !== Object.keys(style).length) return
  const text = '输入偏好：' + selected.join('、') + '。'
  return { name: styleKey, title: styleTitle, type: 'user',
    description: '[as of ' + date + '] ' + text,
    body: 'As of: ' + date + '\n' + text + '\n' + marker }
}
function ownedVersion(item) {
  if (item === null) return 'new'
  if (!item || item.disabled || item.name !== styleKey || item.type !== 'user' || item.title !== styleTitle ||
      typeof item.body !== 'string' || typeof item.description !== 'string') return
  const match = /^\[as of (\d{4}-\d{2}-\d{2})\] 输入偏好：(.+)。$/u.exec(item.description)
  if (!match) return
  const style = {}
  const words = match[2].split('、')
  for (const [field, options] of Object.entries(names)) {
    const key = Object.keys(options).find(k => words.includes(options[k]))
    if (key) style[field] = key
  }
  const expected = makeStyle(style, match[1])
  if (expected?.body === item.body && expected.description === item.description) return item.description
}
function dateOf(now) {
  const d = new Date(now)
  return [d.getFullYear(), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0')].join('-')
}
function tokens(text) {
  const keys = new Set()
  for (const word of text.toLowerCase().match(/[\p{Script=Han}]+|[\p{L}\d_.-]{2,}/gu) ?? []) {
    if (/^\p{Script=Han}/u.test(word)) {
      for (let i = 1; i < word.length; i++) keys.add(word.slice(i - 1, i + 1))
    } else keys.add(word)
  }
  return keys
}
const expression = /输入偏好|语种|礼貌|偏好简|短句|口吻|语气|措辞|标点|简洁|精简|简短|详尽|表达|书写|行文|简体|繁体|中文|英文|英语|语言|拼写|术语|缩写|句式|排版|简明|篇幅|文风|tone|punctuation|concise|brevity|language|wording|spelling|english|chinese|style\b/iu
const noise = new Set(['这个','那个','项目','用户','本次','我们','你的','内容','帮我','请把','一下','the','that','this','for','you','and','with','please'])
function matches(rows, selection, cwd, now) {
  if (!Array.isArray(rows)) return []
  const eligible = []
  for (const row of rows.slice(0, 1000)) {
    if (!row || row.disabled || row.stale || row.expired || row.supersededBy || row.procedure || row.event ||
        row.indexed === false || (row.status !== undefined && row.status !== 'verified') ||
        (row.validFromMs !== undefined && !(row.validFromMs <= now)) ||
        (row.validUntilMs !== undefined && !(row.validUntilMs > now))) continue
    if (row.scope === 'user') {
      if (!selection.user || !['feedback', 'user'].includes(row.type)) continue
    } else if (row.scope === 'project') {
      if (!selection.project || row.cwd !== cwd || !['project', 'feedback', 'reference'].includes(row.type)) continue
    } else continue
    const hint = cleanMemories([row])[0]
    if (!hint || (row.scope === 'user' && !expression.test(hint.text))) continue
    eligible.push({ ...hint, pinned: row.pinned === true })
  }
  return eligible
}
function rank(rows, input) {
  const query = tokens([input.draft, ...(input.history ?? []).slice(-2).map(t => t.text)].join(' '))
  const byScope = { project: [], user: [] }
  for (const row of rows) {
    let score = 0
    for (const word of tokens(row.text)) if (query.has(word) && !noise.has(word)) score++
    if (!score && row.scope === 'project') continue
    byScope[row.scope].push({ ...row, score: score + Number(row.pinned) })
  }
  // Interleave scopes before the common length limit is enforced.
  const first = list => list.sort((a, b) => b.score - a.score).slice(0, 5)
  const projects = first(byScope.project), users = first(byScope.user)
  const order = []
  for (let i = 0; i < 5; i++) order.push(projects[i], users[i])
  return cleanMemories(order.filter(Boolean))
}

// Bound slow or non-cooperative providers as well as well-behaved fetches.
async function timed(signal, ms, fn) {
  const timer = AbortSignal.timeout(ms)
  const guard = AbortSignal.any([signal, timer])
  guard.throwIfAborted()
  let abort
  const cutoff = new Promise((_, reject) => {
    abort = () => reject(guard.reason)
    guard.addEventListener('abort', abort, { once: true })
  })
  try { return await Promise.race([fn(guard), cutoff]) }
  finally { guard.removeEventListener('abort', abort) }
}

export function createMemory(ctx, { now = Date.now, readTimeout = 900 } = {}) {
  const fallback = createAutoMemory(ctx)
  const pending = new Map()
  let writing = false
  const source = () => ctx.get?.('promptAssistMemory') ?? fallback
  const folder = id => ctx.get?.('sessions')?.get(id)?.header?.cwd
  function current(binding) {
    binding.signal.throwIfAborted()
    if (folder(binding.sessionId) !== binding.cwd || source()?.id !== binding.id) throw Error('session changed')
  }
  async function connect(value, signal, discover = false) {
    const { sessionId } = value
    if (typeof sessionId !== 'string' || !sessionId || sessionId.length > 128 || /[\x00-\x1f]/.test(sessionId)) return
    const cwd = folder(sessionId)
    if (typeof cwd !== 'string' || !isAbsolute(cwd)) return
    const provider = source()
    const id = provider?.id
    if (typeof id !== 'string' || !/^[a-zA-Z0-9_.-]{1,80}$/.test(id) || typeof provider.list !== 'function') return
    // Only the settings status request can discover a replacement source.
    // Automatic previews must not share a session ID or cwd under an old grant.
    const granted = value.source === id
    if (!granted && !discover) return
    const args = { sessionId, cwd, signal }
    const access = await provider.access(args)
    if (!['default', 'workspace', 'off'].includes(access?.mode)) return
    const binding = { ...args, id }
    current(binding)
    const userEnabled = access.mode === 'default' && access.userEnabled === true
    const projectEnabled = access.mode !== 'off'
    const user = granted && userEnabled && value.user === true
    const project = granted && projectEnabled && value.project === true
    const writable = userEnabled && typeof provider.readStyle === 'function' && typeof provider.writeStyle === 'function'
    const label = typeof provider.label === 'string' ? provider.label.slice(0, 64) : id
    const info = { status: 'ok', source: id, label, mode: access.mode, userEnabled, projectEnabled, writable }
    return { binding, provider, args, selection: { user, project }, info }
  }
  async function load(link) {
    const { args, selection, provider, binding } = link
    if (!selection.user && !selection.project) return []
    const rows = await provider.list({ ...args, ...selection })
    current(binding)
    return matches(rows, selection, args.cwd, now())
  }
  async function recall(value, input, signal) {
    if (!value || (!value.user && !value.project) || !value.source) return []
    try {
      return await timed(signal, readTimeout, async guard => {
        const link = await connect(value, guard)
        if (!link) return []
        const rows = await load(link)
        return rank(rows, input)
      })
    } catch { return [] }
  }
  async function manage(value, signal) {
    if (!['status', 'preview', 'sync'].includes(value?.action)) return { status: 'input' }
    const confirmation = pending.get(value.confirmation)
    if (value.action === 'sync') {
      pending.delete(value.confirmation)
      if (!confirmation || confirmation.expires <= now()) return { status: 'expired' }
    }
    try {
      return await timed(signal, 5000, async guard => {
        const link = await connect(value, guard, value.action === 'status')
        if (!link) return { status: 'unavailable' }
        const { args, binding, provider, selection, info } = link
        if (value.action === 'status') {
          const rows = await load(link)
          const counts = { user: 0, project: 0 }
          for (const row of rows) counts[row.scope]++
          return { ...info, counts }
        }
        if (!info.writable || !selection.user || value.sync !== true) return { status: 'disabled' }
        if (writing) return { status: 'busy' }
        const record = makeStyle(value.style, dateOf(now()))
        if (!record) return { status: 'input' }
        if (value.action === 'preview') {
          const previous = ownedVersion(await provider.readStyle(args))
          current(binding)
          if (!previous) return { status: 'conflict' }
          if (previous !== 'new' && previous.split('] ')[1] === record.description.split('] ')[1]) return { status: 'unchanged' }
          const key = randomUUID()
          for (const [id, ticket] of pending) {
            if (ticket.expires <= now() || ticket.sessionId === args.sessionId) pending.delete(id)
          }
          if (pending.size >= 32) pending.delete(pending.keys().next().value)
          pending.set(key, { sessionId: args.sessionId, cwd: args.cwd, source: info.source, previous,
            description: record.description, expires: now() + 120000 })
          return { status: 'preview', confirmation: key, description: record.description, update: previous !== 'new' }
        }
        if (confirmation.sessionId !== args.sessionId || confirmation.cwd !== args.cwd ||
            confirmation.source !== info.source || confirmation.description !== record.description) return { status: 'expired' }
        writing = true
        try {
          const previous = ownedVersion(await provider.readStyle(args))
          current(binding)
          if (previous !== confirmation.previous) return { status: 'conflict' }
          if (await provider.writeStyle({ ...args, record }) !== true) return { status: 'unavailable' }
          current(binding)
          const saved = await provider.readStyle(args)
          return { status: ownedVersion(saved) === record.description ? 'saved' : 'unconfirmed' }
        } finally { writing = false }
      })
    } catch { return { status: value.action === 'sync' ? 'unconfirmed' : 'unavailable' } }
  }
  return { recall, manage, clear() { pending.clear() } }
}
