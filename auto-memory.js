// Optional adapter for the local DSH Auto Memory routes. The bridge first
// resolves the live session and applies access() plus the user's scope choices.
// Neither the model nor a browser request supplies a path, URL or memory key.
import { isAbsolute } from 'node:path'

const styleName = 'dsh-prompt-assist-style'
const styleTitle = '提示词输入偏好'
const types = new Set(['user', 'feedback', 'project', 'reference'])
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const line = (value, limit) => typeof value === 'string' && value.length <= limit && !!value.trim() &&
  !/[\x00-\x1f\x7f\u2028\u2029\u202a-\u202e\u2066-\u2069\ud800-\udfff]/u.test(value)

function requireValid(condition) {
  if (!condition) throw new Error('Auto Memory unavailable')
}

function usable(row, scope, now) {
  if (!object(row) || (row.scope !== undefined && row.scope !== scope) ||
      !types.has(row.type) || !line(row.name, 64) || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(row.name) ||
      !line(row.description, 512) || row.indexed !== true || row.disabled !== false ||
      row.stale !== false || row.expired !== false || typeof row.pinned !== 'boolean') return false
  if ((row.status !== undefined && row.status !== 'verified') || row.supersededBy !== undefined ||
      [row.aging, row.event, row.procedure].some(flag => flag !== undefined && flag !== false)) return false
  const { validFromMs: start, validUntilMs: end } = row
  return (start === undefined || (Number.isSafeInteger(start) && start >= 0 && start <= now)) &&
    (end === undefined || (Number.isSafeInteger(end) && end > now))
}

export function createAutoMemory(ctx) {
  // Connection's in-process dispatcher invokes only the installed host routes.
  // An absent service, failed request or unsupported reply is never a blank record.
  async function call(route, signal, params, body) {
    signal?.throwIfAborted()
    try {
      const connection = ctx.connection
      const api = connection.createSharedFetchHandler('/api')
      const url = new URL('/api/auto-memory/' + route, 'http://prompt-assist.internal')
      if (params) url.search = new URLSearchParams(params).toString()
      const request = new Request(url, body === undefined ? { signal } : {
        signal, method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
      })
      const response = await api.fetch(request, connection.browserPeer)
      signal?.throwIfAborted()
      const data = await response.json()
      signal?.throwIfAborted()
      if (route === 'memory.read' && response.status === 404 && data?.error === 'not found') return null
      requireValid(response.ok && object(data))
      return data
    } catch {
      signal?.throwIfAborted()
      // Do not forward the provider's exceptions or error payloads to the UI.
      throw new Error('Auto Memory unavailable')
    }
  }

  return {
    id: 'auto-memory',
    label: 'DSH Auto Memory',
    async access({ sessionId, signal }) {
      requireValid(line(sessionId, 128))
      const { mode } = await call('session.memory-mode', signal, { sessionId })
      requireValid(['default', 'workspace', 'off'].includes(mode))
      if (mode !== 'default') return { mode, userEnabled: false }
      const { effective } = await call('config.get', signal)
      // v1.13 does not expose enableUserScope among editable settings. In that
      // case the bridge still requires an independent user-level opt-in.
      requireValid(object(effective) && (effective.enableUserScope === undefined ||
        typeof effective.enableUserScope === 'boolean'))
      return { mode, userEnabled: effective.enableUserScope !== false }
    },

    async list({ cwd, user, project, signal }) {
      const local = project === true
      if (!local && user !== true) return []
      if (local) requireValid(line(cwd, 4096) && isAbsolute(cwd))
      const { groups } = await call('groups.list', signal, local ? { cwd } : undefined)
      requireValid(Array.isArray(groups))
      // This API returns metadata for every workspace. Only retain summaries
      // from the requested user scope and the exact active project.
      const rows = []
      const now = Date.now()
      for (const group of groups) {
        if (!object(group) || !Array.isArray(group.memories) || group.legacy) continue
        const { scope } = group
        if (scope === 'user') {
          if (user !== true || (group.slug !== undefined && group.slug !== '_user')) continue
        } else if (scope !== 'project' || !local || group.current !== true ||
            (group.workspaceCwd !== undefined && group.workspaceCwd !== cwd)) continue
        for (const row of group.memories) {
          if (!usable(row, scope, now)) continue
          rows.push({ scope, text: row.description.trim(), name: row.name, type: row.type,
            ...(scope === 'project' ? { cwd } : {}), pinned: row.pinned })
        }
      }
      return rows
    },

    async readStyle({ signal }) {
      const data = await call('memory.read', signal, { scope: 'user', name: styleName })
      if (data === null) return null
      const { name, title, type, body, description, disabled, pinned } = data
      requireValid(name === styleName && (data.scope === undefined || data.scope === 'user') &&
        types.has(type) && (title === undefined || typeof title === 'string') &&
        typeof body === 'string' && typeof description === 'string' &&
        typeof disabled === 'boolean' && typeof pinned === 'boolean')
      return { name, title, type, body, description, disabled, pinned }
    },

    async writeStyle({ signal, record }) {
      requireValid(object(record) && record.name === styleName && record.type === 'user' &&
        record.title === styleTitle && (record.scope === undefined || record.scope === 'user') &&
        line(record.description, 160) && typeof record.body === 'string' && record.body.length <= 2000 &&
        record.body.endsWith('\nDSH Prompt Assist · style/v1'))
      // Never set verification, lifecycle or unrelated memory fields here.
      const saved = await call('memory.write', signal, undefined, {
        name: styleName, scope: 'user', type: 'user', title: styleTitle,
        description: record.description, body: record.body,
      })
      requireValid(saved.ok === true && saved.name === styleName)
      return true
    },
  }
}
