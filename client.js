// Loaded directly by the DSH Web / Desktop module loader. No bundled React copy.
window.__ModuleLoader__.load({
  id: 'dsh-prompt-assist',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const url = new URL('/api/dsh-prompt-assist/preview', document.baseURI).href
    const messages = {
      budget: '今日 Token 预算不足，本次未调用模型。可在设置的「用量与预算」中调整。',
      storage: '暂时无法记录用量，本次已暂停。请检查本地存储后重试。',
      uncertain: '暂时无法判断下一步。可以先写几个字，再试试续写。',
      loading: '正在优化提示词…',
      keep: '已保留原文。如需进一步优化，可补充任务对象或目标。',
      changed: '改写可能改变原意。已保留原文，可重新优化。',
      selection: '请重新选择完整的普通文字，避免截断术语、数字、引文或代码。未提交草稿。',
      input: '请检查草稿或设置是否含敏感信息，草稿应为 4000 字符以内的普通文本。',
      rich: '含附件、引用或命令的草稿不参与优化，以免丢失内容。',
      locked: '输入框暂时不可编辑，原文已保留。',
      model: '模型调用失败。请检查当前模型和账号状态，或稍后重试。',
      credential: '请在 DSH 中检查当前账号的登录状态或 API 密钥。未改用其他渠道。',
      forbidden: '当前账号没有使用所选模型的权限。请在 DSH 中检查模型授权。',
      quota: '当前渠道的可用额度不足。请检查所选账号或 API 的用量。',
      rate: '当前渠道请求过于频繁，请稍后重试。草稿已保留。',
      unsupported: '当前渠道不支持这个模型，请在输入框重新选择可用模型。',
      upgrade: '当前渠道要求更新 DSH，请更新后重试。草稿已保留。',
      network: '无法连接当前模型，请检查网络或本机模型服务。草稿已保留。',
      switching: '正在更新模型或账号，请等切换完成后再试。',
      unavailable: '请先在输入框选择可用的模型。',
      timeout: '优化超时，已保留原文。',
      invalid: '模型返回的格式不符合要求，已保留原文。',
      incomplete: '模型返回的内容不完整，已保留原文。',
      stale: '草稿已变更，本次建议已失效。',
      offline: '无法连接提示词优化服务，请检查插件是否启用。',
    }

    function switching({ pending, status }) {
      return !!pending || status === 'selecting' || status === 'loading'
    }
    function routeFor({ current, routable, pending, status }) {
      // A failed selection can leave the previous model marked routable.
      if (!routable || pending || (status && status !== 'ready') || !current?.model || !current.provider) return null
      return { provider: current.provider, model: current.model }
    }

    function newScope() {
      return globalThis.crypto?.randomUUID?.().replaceAll('-', '') ??
        Array.from({ length: 32 }, () => Math.floor(Math.random() * 16).toString(16)).join('')
    }

    function blocked(shell, input, allowEmpty = false, span) {
      if (input.phase !== 'plain' || input.attachmentIds.length || input.occurrences.length
          || shell.draftSnapshot?.quotes?.length || /^\s*[/!]/.test(input.draft)) return 'rich'
      if (!allowEmpty && !input.draft.trim()) return 'setup'
      if ((span ? span.end - span.start : input.draft.length) > 4000) return 'input'
      if (!shell.canInsertReferences()) return 'locked'
      return null
    }

    // DSH uses UTF-16 offsets in the plain draft. Trim the range rather
    // than the replacement so surrounding indentation survives unchanged.
    function trimmedSpan({ draft, draftRev }, range) {
      if (!range) return
      let { start, end } = range
      if (range.draftRev !== draftRev || !Number.isInteger(start) || !Number.isInteger(end) ||
          start < 0 || end <= start || end > draft.length) return
      const raw = draft.slice(start, end)
      if (!raw.trim()) return
      start += raw.length - raw.trimStart().length
      end -= raw.length - raw.trimEnd().length
      return { start, end, draftRev }
    }
    function selectedSpan(input, range, terms) {
      const { draft } = input
      const span = trimmedSpan(input, range)
      if (!span) return
      const { start, end } = span
      const chars = new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(draft)
      if (chars.containing(start)?.index !== start || (end < draft.length && chars.containing(end)?.index !== end)) return
      const crosses = (index, limit) => (index < start && start < limit) || (index < end && end < limit)
      const units = /\x60{3}[\s\S]*?(?:\x60{3}|$)|~~~[\s\S]*?(?:~~~|$)|\x60[^\x60\n]+\x60|“[^”]*”|「[^」]*」|『[^』]*』|"[^"\n]*"|\{\{[^{}]+\}\}|\$\{[^{}]+\}|https?:\/\/[^\s，。；、！？“”<>]+|(?<![\w.+-])[\w.+-]+@[\w.-]+|\d+(?:[.:/-]\d+)*(?:[ \t]*(?:[%％]|万|亿|年|月|周|天|小时|分钟|秒|元|页|行|字|段|条|项|次|个|人|份|篇))?/gu
      // A selection may have excluded the label that the host's sensitive
      // data filter needs to recognize a value. Inspect boundaries locally.
      const secrets = /(?:password|passwd|api[_ -]?key|secret|access[_ -]?token|authorization|密码|密钥|验证码|令牌)\s*["']?\s*[:=：][^\n，。；;,]*|\bbearer\s+\S+|-----BEGIN [^-\n]*PRIVATE KEY[\s\S]*?(?:-----END [^-\n]*PRIVATE KEY-----|$)/giu
      for (const m of draft.matchAll(secrets)) if (m.index < end && m.index + m[0].length > start) return
      const numbers = /(?<![零〇一二三四五六七八九十百千万两])[零〇一二三四五六七八九十百千万两]+(?:万|亿|年|月|周|天|小时|分钟|秒|元|页|行|字|段|条|项|次|个|人|份|篇)/gu
      const paths = /(?:[A-Za-z]:[\\/]|(?:~|\.{1,2})?\/)[\p{L}\p{N}_./\\@+-]+|--[\w-]+/gu
      const patterns = [units, numbers, paths, ...terms.map(t => new RegExp(t.replace(/[.*+?^{}$()|[\]\\]/g, '\\$&'), 'giu'))]
      for (const pattern of patterns) {
        for (const match of draft.matchAll(pattern)) {
          if (match.index >= end) break
          if (crosses(match.index, match.index + match[0].length)) return
        }
      }
      return span
    }
    // A user often leaves the sentence terminator outside a selection.
    // The preview must show exactly what insertText will put in the gap.
    function fitSelection(text, input, span, detail = false) {
      if (!span) return text
      const { draft } = input
      const next = draft.slice(span.end).match(/^[ \t]*([^ \t])/u)?.[1] ?? ''
      if (detail && ((next && !/[。！？.!?\n\r]/u.test(next) && !/[。！？.!?]/u.test(draft[span.end - 1])) ||
          !/(?:^|[。！？.!?\n\r])[ \t]*$/u.test(draft.slice(0, span.start)))) return
      if (/[，。！？、；：,.!?;:]/u.test(next) && !/[，。！？、；：,.!?;:]/u.test(draft[span.end - 1]) &&
          (text.endsWith(next) || /[。.]/u.test(text.at(-1)))) return text.slice(0, -1)
      return text
    }

    // Only project the active session's loaded chat when making a request.
    // No pending items, tool turns, reasoning, images, or session metadata.
    function historyFor(nodes, registry, draft = '', requireLatest = false) {
      const rows = []
      const evaluate = registry?.createEvaluator()
      for (let i = nodes.length - 1; i >= 0 && rows.length < 20 && i >= nodes.length - 60; i--) {
        // Don't start an automatic follow-up from older turns if the latest
        // answer was interrupted, contained a tool call or failed screening.
        if (requireLatest && i < nodes.length - 1 && !rows.length) return []
        const node = nodes[i]
        if (!node?.messageId || node.interrupted) continue
        let role, blocks
        if ((node.kind === 'user' || node.kind === 'steering') && node.source?.kind === 'user') {
          role = 'user'
          blocks = node.content?.filter(b => b.type === 'text')
        } else if (node.kind === 'assistant' && !node.blocks?.some(b => b.kind === 'tool-call')) {
          role = 'assistant'
          blocks = node.blocks?.filter(b => b.kind === 'text')
        }
        if (!blocks?.length) continue
        const text = blocks.map(b => b.text).join('\n').trim()
        if (!text || text.length > 16000 || /^\s*[/!]|[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u202A-\u202E\u2066-\u2069\uE100-\uE11D\uFFFC]/u.test(text)) continue
        try {
          if (evaluate?.({ text, facts: {} }).some(n => n.id === 'secret')) continue
        } catch { continue }
        // Check whole messages before truncating, and never split a surrogate pair.
        if (/(?:password|passwd|api[_ -]?key|secret|access[_ -]?token|authorization|密码|密钥|验证码|令牌)\s*["']?\s*[:=：]|\bbearer\s+\S+|\b(?:sk-|ghp_|github_pat_)[\w-]{8,}|-----BEGIN .*PRIVATE KEY|[\w.+-]+@[\w.-]+\.[a-z]{2,}|\d{11,}/iu.test(text)) continue
        const excerpt = text.slice(0, 1000).replace(/[\uD800-\uDBFF]$/, '').trimEnd()
        if (excerpt) rows.push({ role, text: excerpt })
      }
      return chooseHistory(rows, draft)
    }

    const memoryUrl = new URL('/api/dsh-prompt-assist/memory', document.baseURI).href
    const noMemory = { source: '', user: false, project: false, sync: false }
    function permissions(m) {
      if (typeof m?.source !== 'string' || !/^[a-zA-Z0-9_.-]{1,80}$/.test(m.source) ||
          (m.user !== true && m.project !== true)) return noMemory
      return { source: m.source, user: m.user === true, project: m.project === true,
        sync: m.user === true && m.sync === true }
    }
    const usageUrl = new URL('/api/dsh-prompt-assist/usage', document.baseURI).href
    const sendRequest = (uri, opts) => (globalThis.__DSH_TRANSPORT__?.fetch ?? globalThis.fetch.bind(globalThis))(uri, opts)
    const optionsDefault = { count: 3, delay: 2500, rules: '', terms: [] }

    // Sample recent human requirements ahead of short assistant fragments.
    // Use lexical overlap only for ranking. Never send the ranking or skipped nodes.
    function tokensOf(text) {
      const words = text.toLowerCase().match(/[a-z0-9_.-]{2,}|[\p{Script=Han}]+/gu) ?? []
      const keys = new Set()
      for (const w of words) {
        if (!/^\p{Script=Han}/u.test(w)) keys.add(w)
        else for (let i = 1; i < w.length; i++) keys.add(w.slice(i - 1, i + 1))
      }
      return keys
    }
    function chooseHistory(rows, draft) {
      const latest = rows.find(x => x.role === 'user')
      const query = tokensOf(draft + ' ' + (latest?.text ?? ''))
      const ranked = rows.map((row, i) => {
        let overlap = 0
        for (const key of tokensOf(row.text)) if (query.has(key)) overlap++
        const human = row.role === 'user'
        const score = (i < 2 ? 100 : 0) + (row === latest ? 90 : 0)
          + (human ? 9 : 0) + Math.min(6, overlap) - i
        return { ...row, i, score }
      }).sort((a, b) => b.score - a.score)
      let room = 5000
      const selected = []
      for (const row of ranked) {
        if (!room || selected.length === 6) break
        const text = row.text.slice(0, room).replace(/[\uD800-\uDBFF]$/, '').trimEnd()
        if (text) { selected.push({ ...row, text }); room -= text.length }
      }
      return selected.sort((a, b) => b.i - a.i).map(({ role, text }) => ({ role, text }))
    }

    function selectedLabel({ groups }, { provider, model }) {
      const group = groups?.find(g => g.id === provider)
      const entry = group?.models.find(m => m.id === model)
      return (entry?.name || model) + ' · ' + (group?.name || provider)
    }

    const counters = ['shown', 'accepted', 'polite', 'short', 'full', 'tab', 'revised']
    function counts(data = {}) {
      return Object.fromEntries(counters.map(k => [k, Number.isSafeInteger(data?.[k]) && data[k] > 0 ? data[k] : 0]))
    }
    function traits(text) {
      return {
        polite: /^(请|帮我|麻烦|能否|可以|请问|please\b|could you\b|would you\b)/iu.test(text.trim()),
        short: Array.from(text.trim()).length <= 36, full: /[。！？.!?]$/u.test(text.trim()),
      }
    }
    function learned(p) {
      if (p.accepted < 3) return {}
      const result = {}
      for (const [metric, name, yes, no] of [
        ['polite', 'tone', 'polite', 'direct'], ['short', 'length', 'short', 'normal'],
        ['full', 'punctuation', 'full', 'plain'],
      ]) {
        const ratio = p[metric] / p.accepted
        if (ratio >= 0.67 || ratio <= 0.33) result[name] = ratio >= 0.67 ? yes : no
      }
      return result
    }
    function rankCandidates(items, draft, style) {
      if (!style) return items
      const score = item => {
        const t = traits(draft + item)
        return Number(style.length && t.short === (style.length === 'short') || false) +
          Number(style.punctuation && t.full === (style.punctuation === 'full') || false) +
          Number(style.tone && t.polite === (style.tone === 'polite') || false)
      }
      return items.sort((a, b) => score(b) - score(a))
    }
    function parseOptions(value) {
      // Keep existing preferences, but never restore a legacy prediction route.
      const { count, delay, rules, terms } = value ?? {}
      if (![1, 2, 3].includes(count) || ![800, 1200, 1800, 2500, 4000].includes(delay) ||
          typeof rules !== 'string' || rules.length > 600 ||
          !Array.isArray(terms) || terms.length > 32 ||
          terms.some(t => typeof t !== 'string' || !t.trim() || t.length > 64 || /[\r\n]/.test(t))) return null
      return { count, delay, rules, terms }
    }

    function createPreference(ctx) {
      const keys = { auto: 'autoPreview.v1', tab: 'tab.v1', context: 'context.v1', adaptive: 'adaptive.v1',
        learn: 'learning.v1', memory: 'memory.v1', options: 'options.v1', profile: 'counts.v1' }
      const key = name => 'dsh-prompt-assist.' + keys[name]
      const observers = new Set()
      function read(name) {
        try {
          let raw = window.localStorage.getItem(key(name))
          // The previous local build used a different package name. Inherit
          // just the three boolean preferences, without changing the old keys.
          if (raw === null && ['auto','tab','context'].includes(name)) {
            raw = window.localStorage.getItem('dsh-prompt-optimizer.' + keys[name])
          }
          if (name === 'memory') return permissions(JSON.parse(raw || 'null'))
          if (name === 'options') return parseOptions(JSON.parse(raw || 'null')) ?? optionsDefault
          if (name === 'profile') return counts(JSON.parse(raw || '{}'))
          return raw === null ? name === 'tab' || name === 'context' || name === 'adaptive' : raw === 'true'
        } catch { return name === 'memory' ? noMemory : name === 'profile' ? counts() : name === 'options' ? optionsDefault : false }
      }
      let value = { ...Object.fromEntries(Object.keys(keys).map(k => [k, read(k)])), saveError: false }
      function update(changes) {
        value = { ...value, ...changes }
        for (const notify of observers) notify()
      }
      function onStorage(event) {
        const patch = {}
        for (const name of Object.keys(keys)) {
          if (event.key === key(name) || event.key === null) patch[name] = read(name)
        }
        if (Object.keys(patch).length) update(patch)
      }
      ctx.effect(() => {
        window.addEventListener('storage', onStorage)
        return () => window.removeEventListener('storage', onStorage)
      })
      function set(name, v) {
        if (name === 'options') {
          v = parseOptions(v)
          if (!v) return false
        }
        try { window.localStorage.setItem(key(name), JSON.stringify(v)) }
        catch {
          update({ ...(name === 'memory' ? { memory: noMemory } : typeof v === 'boolean' ? { [name]: false } : {}), saveError: true })
          return false
        }
        update({ [name]: v, saveError: false })
        return true
      }
      return {
        get: () => value,
        subscribe(fn) { observers.add(fn); return () => observers.delete(fn) },
        set,
        record(type, text) {
          if (!value.learn) return
          const p = read('profile')
          if (type === 'shown') p.shown++
          else {
            p.accepted++
            p[type]++
            for (const [k, present] of Object.entries(traits(text))) if (present) p[k]++
          }
          set('profile', p)
        },
      }
    }

    function validSuffix(text) {
      return typeof text === 'string' && text.trim() && text.length <= 160 &&
        !/[\x00-\x1f\x7f\u2028\u2029\u202A-\u202E\u2066-\u2069\uD800-\uDFFF]/u.test(text)
    }
    async function consume(response, onDelta) {
      if (!response.headers?.get('content-type')?.includes('ndjson')) return response.json()
      const reader = response.body?.getReader()
      const decoder = new TextDecoder()
      let buffer = ''
      function line(raw) {
        const row = JSON.parse(raw)
        if (row?.type === 'done') return row
        if (row?.type === 'delta') onDelta(validSuffix(row.suffix) ? row.suffix : '')
      }
      try {
        while (reader) {
          const { done, value } = await reader.read()
          buffer += decoder.decode(value, { stream: !done })
          if (buffer.length > 512000) throw new Error('response too large')
          const lines = buffer.split('\n')
          buffer = lines.pop()
          if (done) lines.push(buffer)
          for (const raw of lines) {
            if (!raw.trim()) continue
            const result = line(raw)
            if (result) return result
          }
          if (done) break
        }
        return { status: 'incomplete' }
      } finally { reader?.releaseLock() }
    }

    function sameAnswer(a, b) {
      if (a === b) return true
      if (a?.kind !== b?.kind || a?.interrupted !== b?.interrupted) return false
      if (a?.blocks === b?.blocks) return true
      return Array.isArray(a?.blocks) && a.blocks.length === b?.blocks?.length && a.blocks.every((block, i) =>
        block.kind === b.blocks[i].kind && (block.kind !== 'text' || block.text === b.blocks[i].text))
    }

    function createController(shell, directory, preference, registry, sessionId) {
      let scope
      let snapshot = { status: 'idle', quiet: 'normal', ...preference.get() }
      const listeners = new Set()
      let detach, timer, active, lastInput, lastRoute, editor, actions
      let nodes = []
      let editing = false
      let busy = false, nextTimer, predictedFor, paused
      let replyPending = false, completedId
      let composition, settleTimer, quietTimer, quietUntil, historyTimer
      let quiet = 'normal', declines = [], selected = false
      const get = () => snapshot
      function publish() { for (const notify of listeners) notify() }
      function show(status, extra = {}) {
        snapshot = { ...extra, status, quiet, selected, ...preference.get() }
        if (editor) {
          const hint = snapshot.suffix || snapshot.partial
          if (snapshot.partial) editor.setAttribute('data-dpa-streaming', '')
          else editor.removeAttribute('data-dpa-streaming')
          if (hint) {
            editor.style.setProperty('--dpa-suffix', JSON.stringify(hint))
            editor.setAttribute('data-dpa-ghost', '')
          } else {
            editor.removeAttribute('data-dpa-ghost')
            editor.style.removeProperty('--dpa-suffix')
          }
        }
        publish()
      }
      function stopNext() {
        clearTimeout(nextTimer)
        nextTimer = paused = undefined
      }
      function cancel() {
        stopNext()
        clearTimeout(timer)
        clearTimeout(settleTimer)
        composition = undefined
        active?.abort()
        active = undefined
      }
      function close() { cancel(); show('idle') }
      // Rejection history is local to this controller. Blur, ordinary edits,
      // ignored previews, unfinished responses and manual work are neutral.
      function resetQuiet() {
        clearTimeout(quietTimer)
        quietUntil = undefined
        declines = []
        quiet = 'normal'
      }
      function resume() {
        resetQuiet()
        snapshot = { ...snapshot, quiet }
        publish()
      }
      function dismiss(offer = snapshot.offer) {
        if (offer !== snapshot.offer) return
        if (snapshot.adaptive && snapshot.automatic && (snapshot.suffix || snapshot.status === 'ready')) {
          const now = Date.now()
          declines = declines.filter(t => now - t < 120000)
          declines.push(now)
          if (declines.length >= 2) {
            quiet = declines.length >= 3 || !snapshot.tab ? 'paused' : 'tail'
            clearTimeout(quietTimer)
            const duration = quiet === 'paused' ? 300000 : 120000
            quietUntil = now + duration
            quietTimer = setTimeout(resume, duration)
          }
        }
        close()
      }
      function refreshPreference() {
        const pref = preference.get()
        if (!pref.adaptive || !pref.auto || pref.tab !== snapshot.tab) resetQuiet()
        if (composition && (pref.tab !== snapshot.tab || pref.auto !== snapshot.auto)) cancel()
        if (!pref.auto || !pref.tab || !pref.context) stopNext()
        if (!pref.auto || pref.options !== snapshot.options) clearTimeout(timer)
        if (snapshot.status !== 'setup' && (
            pref.options !== snapshot.options || pref.memory !== snapshot.memory || pref.learn !== snapshot.learn || (!pref.auto && snapshot.automatic) || pref.context !== snapshot.context ||
            (!pref.tab && snapshot.inline))) return close()
        snapshot = { ...snapshot, ...pref, quiet }
        publish()
      }
      function editorReady() {
        return !composition && editor?.isContentEditable && !editor.hasAttribute('data-composer-composing') &&
          !editor.hasAttribute('aria-activedescendant') && !editor.style.getPropertyValue('--dsh-composer-hint') &&
          (!shell.editor || shell.editor.getRootElement() === editor)
      }
      function atEnd(input) {
        if (document.activeElement !== editor || !editorReady()) return false
        const span = actions.captureInsertion()
        return span?.draftRev === input.draftRev && span.start === span.end && span.end === input.draft.length
      }
      function justAnswered() {
        return completedId && completedId === nodes.at(-1)?.messageId
      }
      // A click on plain message text focuses the transcript scroll container.
      // Leave focus alone when the user has scrolled up to read an older turn.
      function onTranscript(target, view) {
        return target.tagName === 'DIV' && target.tabIndex === -1 && !target.isContentEditable &&
          target.closest('[data-conversation-content]') === view && target.querySelector(':scope > [data-chat-flow]') &&
          target.scrollHeight - target.clientHeight - target.scrollTop <= 2
      }
      // DSH may replace the first-turn composer, leaving focus on the page.
      function canRestoreFocus(input) {
        const target = document.activeElement
        if (!justAnswered() || busy || !target ||
            document.hidden || !document.hasFocus() || input.draft || blocked(shell, input, true) || !editorReady() ||
            document.getSelection()?.isCollapsed === false || window.matchMedia?.('(pointer: coarse)').matches ||
            document.querySelector('[data-global-panel], [role="dialog"][aria-modal="true"], [data-menu-popup], [role="menu"]')) return false
        const view = editor.closest('[data-conversation-content]')
        if (view?.dataset.conversationVariant !== 'main' || view.dataset.conversationSession !== sessionId) return false
        if (target !== document.body && target !== document.documentElement && !onTranscript(target, view)) return false
        const visible = [...document.querySelectorAll('[data-conversation-variant="main"] [data-composer-input]')]
          .filter(el => !el.closest('[inert], [aria-hidden="true"]') && el.checkVisibility?.({ visibilityProperty: true, opacityProperty: true }))
        return visible.length === 1 && visible[0] === editor
      }
      function canPredict() {
        const answer = nodes.at(-1)
        return !busy && !editing && quiet === 'normal' && !composition && historyTimer === undefined &&
          snapshot.status === 'idle' && snapshot.auto && snapshot.tab &&
          snapshot.context && editor && answer?.kind === 'assistant' && answer.messageId &&
          !answer.interrupted && (predictedFor !== answer.messageId || !!paused)
      }
      function scheduleNext() {
        if (nextTimer !== undefined || !canPredict()) return
        // Allow the host to settle the editor, session and chat projections.
        // Recheck everything before passing even a single excerpt to the model.
        nextTimer = setTimeout(() => {
          nextTimer = undefined
          if (!canPredict() || !lastRoute || document.hidden || !document.hasFocus()) return
          const input = shell.state.getSnapshot()
          if (input.draft || blocked(shell, input, true)) return
          if (paused) {
            if (!atEnd(input)) return
            const { preview, expires, shown } = paused
            paused = undefined
            if (preview.rev === input.draftRev && Date.now() < expires) {
              show('ghost', preview)
              if (!shown) preference.record('shown')
            }
            return
          }
          if (!atEnd(input) && !canRestoreFocus(input)) return
          const history = historyFor(nodes, registry, '', true)
          if (history.length) void run(true, history)
        }, 400)
      }
      function blur() {
        if (composition) close()
        clearTimeout(timer)
        if (snapshot.automatic && !snapshot.next && snapshot.status === 'loading') close()
        if (!justAnswered()) {
          clearTimeout(nextTimer)
          nextTimer = undefined
        }
        // Keep a request already in flight on a brief trip to another control.
        // Hiding the document or changing the draft still cancels it.
        if (snapshot.automatic && snapshot.next) {
          if (snapshot.status === 'loading') return
          if (snapshot.suffix) {
            paused = { preview: snapshot, expires: Date.now() + 60000, shown: true }
            show('idle')
            return
          }
        }
        dismissInline()
      }
      function schedule() {
        if (!snapshot.auto || editing || composition || quiet === 'paused' || document.hidden || !lastRoute ||
            lastInput.draft.trim().length < (snapshot.tab && editor ? 2 : 6) || blocked(shell, lastInput)) return
        timer = setTimeout(() => {
          if (snapshot.auto && !document.hidden && document.hasFocus() &&
              (!editor || atEnd(lastInput))) void run(true)
        }, snapshot.options.delay)
      }
      // Observe native undo/redo before Lexical publishes its draft. Let it
      // handle the event; only suppress automatic work for this edit turn.
      function historyEdit(e) {
        if (e.isComposing || e.altKey || composition || e.target !== editor) return
        const shortcut = (e.metaKey || e.ctrlKey) && (/^z$/i.test(e.key) || (e.ctrlKey && /^y$/i.test(e.key)))
        if (!shortcut && e.inputType !== 'historyUndo' && e.inputType !== 'historyRedo') return
        clearTimeout(historyTimer)
        historyTimer = setTimeout(() => { historyTimer = undefined }, 0)
        close()
      }
      // Keep only the validated tail. The rewrite and its diff were computed
      // for a different revision, even when one of the completions still fits.
      function follow(previous, preview, input) {
        if (!preview.suffix || preview.rev !== previous.draftRev || !snapshot.tab || editing ||
            !input.draft.startsWith(previous.draft) || blocked(shell, input, true) ||
            document.hidden || !document.hasFocus() || !atEnd(input)) return false
        const typed = input.draft.slice(previous.draft.length)
        if (typed && typed === preview.suffix) { close(); return true }
        const candidates = preview.candidates.filter(s => s.startsWith(typed))
          .map(s => s.slice(typed.length)).filter(validSuffix)
        if (!candidates.length) {
          if (!preview.candidates.includes(typed)) return false
          close()
          return true
        }
        const index = Math.max(0, candidates.indexOf(preview.suffix.slice(typed.length)))
        const { automatic, routeLabel, cached, reference } = preview
        cancel()
        show('ghost', { automatic, routeLabel, cached, reference, rev: input.draftRev, offer: {},
          inline: true, next: !input.draft && preview.next, suffix: candidates[index], candidates, index })
        return true
      }
      function startComposition() {
        const pending = composition ?? { input: lastInput, preview: snapshot }
        close()
        composition = pending
      }
      function finishComposition() {
        const pending = composition
        if (!pending) return
        // Lexical may publish the committed characters after compositionend.
        let tries = 0
        function settle() {
          if (composition !== pending) return
          if (editor.hasAttribute('data-composer-composing') && tries++ < 10) {
            settleTimer = setTimeout(settle, 16)
            return
          }
          composition = undefined
          if (!atEnd(lastInput) || follow(pending.input, pending.preview, lastInput)) return
          if (lastInput.draft !== pending.input.draft) schedule()
        }
        settleTimer = setTimeout(settle, 0)
      }
      function sync() {
        const input = shell.state.getSnapshot()
        const selection = directory.getSnapshot()
        const route = routeFor(selection)
        const changed = input.draftRev !== lastInput.draftRev || input.draft !== lastInput.draft
        const sameRoute = route?.provider === lastRoute?.provider && route?.model === lastRoute?.model
        // DSH invalidates the directory while reloading credentials, even
        // when the provider and model will have the exact same names.
        if (route && !sameRoute) scope = newScope()
        const previous = lastInput
        const invalidated = !sameRoute || input.phase !== lastInput.phase
          || input.attachmentIds.length !== lastInput.attachmentIds.length
          || input.occurrences.length !== lastInput.occurrences.length
        lastInput = input
        lastRoute = route
        if (!changed && !invalidated) {
          if (snapshot.status === 'switching' && !switching(selection)) show('unavailable')
          return
        }
        selected = false
        if (historyTimer !== undefined) return close()
        if (!invalidated && composition) return
        if (!invalidated && input.draft !== previous.draft && follow(previous, snapshot, input)) return
        close()
        if (!input.draft) scheduleNext()
        else if (changed && sameRoute) schedule()
      }
      function visibility() {
        if (document.hidden) close()
        else scheduleNext()
      }
      function subscribe(notify) {
        if (!listeners.size) {
          if (quietUntil) {
            const remaining = quietUntil - Date.now()
            if (remaining <= 0) resetQuiet()
            else quietTimer = setTimeout(resume, remaining)
          }
          scope = newScope()
          lastInput = shell.state.getSnapshot()
          lastRoute = routeFor(directory.getSnapshot())
          const stopDraft = shell.state.subscribe(sync)
          const stopModel = directory.subscribe(sync)
          const stopPreference = preference.subscribe(refreshPreference)
          refreshPreference()
          document.addEventListener('visibilitychange', visibility)
          window.addEventListener('focus', scheduleNext)
          scheduleNext()
          detach = () => {
            stopDraft()
            stopModel()
            stopPreference()
            document.removeEventListener('visibilitychange', visibility)
            window.removeEventListener('focus', scheduleNext)
          }
        }
        listeners.add(notify)
        return () => {
          listeners.delete(notify)
          if (listeners.size) return
          detach()
          clearTimeout(quietTimer)
          close()
          lastInput = lastRoute = undefined
        }
      }
      function setNodes(current, responding = false, running = responding) {
        const next = current ?? []
        const previous = nodes.at(-1), latest = next.at(-1)
        const changed = nodes.length !== next.length || previous?.messageId !== latest?.messageId ||
          ((snapshot.next || paused || composition?.preview.next) && !sameAnswer(previous, latest))
        busy = responding
        if (running) {
          replyPending = true
          completedId = undefined
        } else if (!busy && replyPending && latest?.kind === 'assistant') {
          completedId = latest.messageId
          replyPending = false
        }
        if (changed || busy) stopNext()
        if ((snapshot.context && changed && (snapshot.inline || snapshot.status === 'ready' || snapshot.review || active || composition)) ||
            (busy && (composition || (snapshot.next && snapshot.automatic)))) close()
        nodes = next
        scheduleNext()
      }
      async function run(automatic = false, nextHistory) {
        const input = shell.state.getSnapshot()
        const next = !!nextHistory
        if (composition || editor?.hasAttribute('data-composer-composing') ||
            (automatic && (quiet === 'paused' || (!next && editor && !atEnd(input))))) return
        const { options, learn, profile } = snapshot
        const manualEdit = !automatic && !next
        const range = manualEdit && actions?.captureInsertion()
        const choosing = manualEdit && (selected || (range && range.start !== range.end))
        const span = choosing ? selectedSpan(input, range, options.terms) : null
        if ((choosing && !span) || (manualEdit && actions && range?.draftRev !== input.draftRev)) {
          cancel()
          show('selection')
          return
        }
        const inline = next || (automatic && snapshot.tab && atEnd(input))
        const short = input.draft.trim().length < 6
        if (automatic && !inline && (short || quiet === 'tail')) return
        const mode = next ? 'next' : inline ? (short || quiet === 'tail' ? 'complete' : 'both') : 'rewrite'
        // Every mode uses the owning session's current selection at dispatch.
        const selection = directory.getSnapshot()
        const route = routeFor(selection)
        const reason = blocked(shell, input, next, span) ||
          (!route && (switching(selection) ? 'switching' : 'unavailable'))
        if (reason) {
          if (!automatic) { cancel(); show(reason) }
          return
        }
        const routeLabel = selectedLabel(selection, route)
        const draft = span ? input.draft.slice(span.start, span.end) : input.draft
        const history = nextHistory ?? (!span && snapshot.context ? historyFor(nodes, registry, draft) : [])
        const body = { provider: route.provider, model: route.model, draft, scope }
        if (span) body.selection = true
        // Every automatic empty-box suggestion must be adoptable as soon as
        // it becomes visible. Only display the validated, complete response.
        if (inline) Object.assign(body, { mode, count: options.count, stream: !(automatic && next) })
        if (history.length) body.history = history
        const { source, user, project } = snapshot.memory
        if (!span && snapshot.context && source && (user || project)) body.memory = { sessionId, source, user, project }
        if (options.rules && (mode === 'rewrite' || mode === 'both')) body.rules = options.rules
        const terms = span ? options.terms.filter(t => draft.toLowerCase().includes(t.toLowerCase())) : options.terms
        if (terms.length) body.terms = terms
        const style = learn && learned(profile)
        if (style && Object.keys(style).length) body.style = style
        cancel()
        if (next) predictedFor = nodes.at(-1)?.messageId
        const task = new AbortController()
        active = task
        show('loading', { automatic, inline, next, routeLabel, span })
        const timeout = setTimeout(() => {
          if (active === task) { cancel(); show('timeout', { routeLabel }) }
        }, next || mode === 'complete' ? 18000 : 40000)
        try {
          const response = await sendRequest(url, {
            method: 'POST', headers: { 'content-type': 'application/json' },
            signal: task.signal, body: JSON.stringify(body),
          })
          const data = await consume(response, partial => {
            if (active !== task || !body.stream || !response.ok || !atEnd(input)) return
            show('loading', { automatic, inline, next, partial, routeLabel })
          })
          if (active !== task || task.signal.aborted) return
          sync()
          if (active !== task) return
          if (automatic && !next && editor && (!atEnd(input) || !document.hasFocus() || document.hidden)) return close()
          const valid = response.ok && (data?.status === 'ready' || data?.status === 'keep')
          let away = automatic && next && (document.activeElement !== editor || !document.hasFocus())
          const suggestions = valid && inline && (away || atEnd(input)) ?
            [data.suffix, ...(Array.isArray(data.candidates) ? data.candidates : [])].filter(validSuffix) : []
          const candidates = rankCandidates([...new Set(suggestions)].slice(0, options.count), input.draft, style)
          const suffix = candidates[0]
          if (suffix && away && canRestoreFocus(input)) {
            shell.focus()
            if (active !== task) return
            away = !atEnd(input)
          }
          const used = data?.memoryUsed
          const reference = used && used.user + used.project > 0
            ? '参考记忆 · 用户 ' + used.user + ' / 项目 ' + used.project : ''
          const extra = { automatic, next, inline: !!suffix, suffix, candidates, index: 0, rev: input.draftRev, span, offer: {},
            cached: !!data?.cached, reference, routeLabel }
          if (valid && data.status === 'ready' && mode !== 'next' && mode !== 'complete' &&
              typeof data.rewrite === 'string' && data.rewrite.trim() && typeof data.intent === 'string') {
            const text = fitSelection(data.rewrite, input, span)
            const expanded = span && typeof data.expanded === 'string' && data.expanded.startsWith(draft) &&
              data.expanded.length > draft.length && data.expanded.length <= 4000
              ? fitSelection(data.expanded, input, span, true) : undefined
            if (!text.trim() || text === draft) return show('keep', { routeLabel, span })
            const detail = expanded && data.expanded.slice(draft.length).replace(/^[。.]?\s*/u, '')
            show('ready', { ...extra, original: draft, intent: data.intent, text, expanded, detail, diff: false })
            preference.record('shown')
          } else if (suffix && away) {
            paused = { preview: extra, expires: Date.now() + 60000, shown: false }
            show('idle')
          } else if (suffix) {
            show('ghost', extra)
            preference.record('shown')
          } else if (valid && next && !automatic) {
            show('uncertain')
          } else if (automatic && response.ok && (data?.status === 'changed' || (valid && inline))) {
            show('idle')
          } else if (response.ok && data?.status === 'changed' && data.review) {
            show('changed', { ...extra, original: draft, review: data.review })
          } else if (valid && typeof data.intent === 'string') {
            show('keep', { intent: data.intent, reference, routeLabel })
          } else {
            show(Object.hasOwn(messages, data?.status) ? data.status : 'invalid', { routeLabel })
          }
        } catch {
          if (active === task) show('offline')
        } finally {
          clearTimeout(timeout)
          if (active === task) active = undefined
        }
      }
      function cycle(step) {
        const { candidates, index } = snapshot
        if (!snapshot.suffix || candidates?.length < 2 || !atEnd(shell.state.getSnapshot())) return
        const next = (index + candidates.length + step) % candidates.length
        show(snapshot.status, { ...snapshot, offer: {}, index: next, suffix: candidates[next] })
      }
      function toggleDiff() {
        if (snapshot.status !== 'ready') return
        snapshot = { ...snapshot, diff: !snapshot.diff }
        publish()
      }
      function restore(offer) {
        const { review, rev, original, span, routeLabel } = snapshot
        if (snapshot.status !== 'changed' || snapshot.offer !== offer || review?.kind !== 'assignment' ||
            typeof review.repaired !== 'string' || !review.repaired.trim()) return
        const input = shell.state.getSnapshot()
        if (rev !== input.draftRev || blocked(shell, input, false, span)) return show('stale')
        const text = fitSelection(review.repaired, input, span)
        if (text === original) return show('keep', { span, routeLabel })
        show('ready', { rev, original, span, routeLabel, offer: {}, text, restored: true, diff: false })
        preference.record('shown')
      }
      function adopt(target, append = false, offer = snapshot.offer, expand = false) {
        const preview = snapshot
        if (offer !== preview.offer || (expand && (!preview.span || !preview.expanded))) return
        if (append ? !preview.suffix : preview.status !== 'ready') return
        const input = shell.state.getSnapshot()
        const { span } = preview
        if (blocked(shell, input, append, span) || input.draftRev !== preview.rev ||
            (span && input.draft.slice(span.start, span.end) !== preview.original) ||
            (append && !atEnd(input))) return show('stale')
        editing = true
        try {
          const text = append ? preview.suffix : expand ? preview.expanded : preview.text
          const accepted = target.insertText(text, span ?? {
            start: append ? input.draft.length : 0, end: input.draft.length, draftRev: preview.rev,
          })
          if (!accepted) return show('stale')
          resetQuiet()
          selected = false
          close()
          preference.record(append ? 'tab' : 'revised', append ? input.draft + text : text)
          shell.focus()
        } finally { editing = false }
      }
      function dismissInline() {
        if (!snapshot.inline) return
        if (snapshot.status === 'ready') show('ready', { ...snapshot, suffix: null, inline: false })
        else close()
      }
      function keydown(e) {
        // Bubble after Lexical so DSH's own command/reference menus get first choice.
        if (e.target !== editor || e.defaultPrevented || e.isComposing || e.keyCode === 229 ||
            e.shiftKey || e.ctrlKey || e.metaKey || composition ||
            editor.hasAttribute('data-composer-composing')) return
        if (e.key === 'Escape' && !e.altKey && !e.repeat && editorReady() &&
            (snapshot.inline || snapshot.status === 'ready' || snapshot.status === 'changed')) {
          e.preventDefault()
          e.stopPropagation()
          dismiss()
          return
        }
        if (!snapshot.tab) return
        if (e.altKey) {
          if (snapshot.suffix && snapshot.candidates.length > 1 && atEnd(shell.state.getSnapshot()) && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
            e.preventDefault()
            e.stopPropagation()
            cycle(e.key === 'ArrowDown' ? 1 : -1)
          }
          return
        }
        if (e.key !== 'Tab') return
        const input = shell.state.getSnapshot()
        if (!atEnd(input) || blocked(shell, input, true)) return
        if (snapshot.suffix || (snapshot.inline && snapshot.status === 'loading')) {
          e.preventDefault()
          e.stopPropagation()
          if (!e.repeat && snapshot.suffix) adopt(actions, true)
          return
        }
        if (input.draft.trim() || !snapshot.context || !lastRoute || e.repeat) return
        const history = historyFor(nodes, registry)
        if (!history.length) return
        e.preventDefault()
        e.stopPropagation()
        void run(false, history)
      }
      function bind(seat, inputActions) {
        editor = seat?.querySelector('[data-composer-input]')
        if (!editor) return
        actions = inputActions
        function selection() {
          if (composition || editor.hasAttribute('data-composer-composing')) return
          if (document.activeElement !== editor) return blur()
          const range = actions.captureInsertion()
          const choosing = !!range && range.start !== range.end
          if (choosing !== selected) {
            selected = choosing
            snapshot = { ...snapshot, selected }
            publish()
          }
          if (snapshot.span) {
            const next = choosing && trimmedSpan(shell.state.getSnapshot(), range)
            if (next?.start !== snapshot.span.start || next?.end !== snapshot.span.end) return close()
          } else if (choosing) {
            clearTimeout(timer)
            if (snapshot.automatic || active || snapshot.status === 'ready' || snapshot.review) return close()
          }
          if (snapshot.inline && !atEnd(shell.state.getSnapshot())) dismissInline()
        }
        // Lexical can publish its caret after the browser's selectionchange.
        // Navigation must also dismiss the suggestion when that event races.
        function onNavigation(e) {
          if (e.altKey) return
          if (e.key === 'ArrowLeft' || e.key === 'ArrowUp' || e.key === 'Home') dismissInline()
          else selection()
        }
        editor.addEventListener('keyup', onNavigation)
        editor.addEventListener('keydown', historyEdit, true)
        editor.addEventListener('beforeinput', historyEdit, true)
        editor.addEventListener('pointerup', selection)
        seat.addEventListener('keydown', keydown)
        editor.addEventListener('focus', scheduleNext)
        editor.addEventListener('blur', blur)
        editor.addEventListener('compositionstart', startComposition, true)
        editor.addEventListener('compositionend', finishComposition)
        document.addEventListener('selectionchange', selection)
        return () => {
          editor.removeEventListener('keyup', onNavigation)
          editor.removeEventListener('keydown', historyEdit, true)
          editor.removeEventListener('beforeinput', historyEdit, true)
          clearTimeout(historyTimer)
          historyTimer = undefined
          editor.removeEventListener('pointerup', selection)
          seat.removeEventListener('keydown', keydown)
          editor.removeEventListener('focus', scheduleNext)
          editor.removeEventListener('blur', blur)
          editor.removeEventListener('compositionstart', startComposition, true)
          editor.removeEventListener('compositionend', finishComposition)
          document.removeEventListener('selectionchange', selection)
          selected = false
          close()
          editor = actions = undefined
          replyPending = false
          completedId = undefined
          nodes = []
        }
      }
      function toggle(name) {
        preference.set(name, !snapshot[name])
        show('setup')
        clearTimeout(timer)
      }
      function settings() {
        if (snapshot.status === 'setup') return close()
        cancel()
        show('setup')
      }
      return { get, subscribe, run, close, dismiss, restore, resume, settings, cycle, toggleDiff, directory, sessionId,
        toggleAdaptive: () => toggle('adaptive'),
        saveOptions: options => preference.set('options', options),
        saveMemory: grants => preference.set('memory', permissions(grants)), toggleLearn: () => toggle('learn'),
        clearProfile: () => preference.set('profile', counts()), toggleAuto: () => toggle('auto'),
        toggleTab: () => toggle('tab'), toggleContext: () => toggle('context'), adopt, bind, setNodes }
    }

    function icon(path, size = 16) {
      return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none',
        stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round',
        strokeLinejoin: 'round', 'aria-hidden': true }, h('path', { d: path }))
    }
    const spark = () => icon('M10 4c1.2 6 2.5 7.3 8 8.5-5.5 1.2-6.8 2.5-8 8.5-1.2-6-2.5-7.3-8-8.5C7.5 11.3 8.8 10 10 4ZM19 2v6m-3-3h6')
    function button(label, action, css, ...children) {
      return h('button', { type: 'button', title: label, 'aria-label': label, className: css,
        onMouseDown: css === 'dpa-start' ? e => e.preventDefault() : undefined,
        onClick: () => action() }, ...children)
    }
    function Pager({ ctrl, index, total }) {
      const arrow = (step, label, path) => h('button', {
        type: 'button', title: label + ' · Alt + ' + (step < 0 ? '↑' : '↓'), 'aria-label': label,
        onMouseDown: e => e.preventDefault(), onClick: () => ctrl.cycle(step),
      }, icon(path, 13))
      return h('span', { className: 'dpa-pager' },
        arrow(-1, '上一个候选', 'm15 6-6 6 6 6'),
        h('span', { 'aria-live': 'polite' }, index + 1, '/', total),
        arrow(1, '下一个候选', 'm9 6 6 6-6 6'))
    }
    function Toolbar({ optimizer: ctrl, inputActions, useConversation, useSession }) {
      const { status, auto, context, suffix, next, inline, index, candidates, partial, cached, reference, routeLabel,
        quiet, selected, offer } =
        React.useSyncExternalStore(ctrl.subscribe, ctrl.get)
      const mount = React.useRef(null)
      const nodes = useConversation(s => context ? s.views.get('chat')?.legacy?.nodes : undefined)
      const running = useSession(s => !!s.running)
      const unavailable = useSession(s => !!(s.pendingSubmissions?.length || s.removed ||
        s.promptError || (s.openState && s.openState !== 'open')))
      const streaming = useConversation(s => {
        const chat = s.views.get('chat')?.legacy
        return !!(chat?.partial || chat?.runningCalls?.length)
      })
      React.useLayoutEffect(() => ctrl.bind(mount.current?.closest('[data-composer-seat]'), inputActions),
        [ctrl, inputActions])
      React.useLayoutEffect(() => ctrl.setNodes(nodes, running || streaming || unavailable, running || streaming),
        [ctrl, nodes, running, streaming, unavailable, inputActions])
      const busy = status === 'loading'
      const label = busy ? partial ? '生成中' : next ? '预测中' : inline ? '思考中' : '取消'
        : selected ? '优化选区' : quiet === 'tail' ? '仅续写' : quiet === 'paused' ? '手动' : auto ? '自动' : '优化'
      const compact = !busy && (selected ? '选区' : quiet !== 'normal' ? label : undefined)
      return h('span', { className: 'dpa-tools', ref: mount, 'data-compact': compact,
        'data-on': (auto && quiet !== 'paused') || !!selected || busy || !!suffix || status === 'ready' },
        suffix && candidates.length > 1 && h(Pager, { ctrl, index, total: candidates.length }),
        suffix ? h('button', { type: 'button', className: 'dpa-accept',
          title: [routeLabel, reference, cached && '已复用建议', 'Tab 采纳灰字，Esc 忽略'].filter(Boolean).join(' · '),
          'aria-label': '采纳续写',
          onMouseDown: e => e.preventDefault(), onClick: () => ctrl.adopt(inputActions, true, offer) },
          h('kbd', null, 'Tab'), '采纳') :
        button(busy ? '取消优化' : selected ? '优化选区' : '优化提示词', busy ? ctrl.close : ctrl.run, 'dpa-start',
          spark(), h('span', { role: 'status', 'data-compact': compact }, label)),
        button('提示词优化设置', ctrl.settings, 'dpa-options', icon('m6 9 6 6 6-6', 13)))
    }
    function option(label, checked, onChange, hint, disabled = false) {
      return h('div', { className: 'dpa-option' },
        h('label', null, h('input', { type: 'checkbox', checked, onChange, disabled }), label),
        h('span', null, hint))
    }
    function field(label, type, props, children) {
      return h('label', { className: 'dpa-field' }, label,
        h(type, { 'aria-label': label, ...props }, children))
    }
    function choice(value, label) { return h('option', { key: value, value }, label) }

    function Usage({ stats, budget, change, refresh, error }) {
      if (!stats) return h('div', { role: 'status' }, error ? '用量读取失败。' : '正在读取用量…',
        error && button('重试', refresh, 'dpa-plain', '重试'))
      const used = stats.input + stats.output + stats.estimated
      const number = n => n.toLocaleString('zh-CN')
      const display = [['输入', stats.input], ['输出', stats.output], ['模型请求', stats.requests], ['缓存命中', stats.hits]]
      return h('div', { className: 'dpa-usage' },
        h('div', { className: 'dpa-row' }, h('strong', null, '今日用量 · ', stats.date),
          h('span', null, number(used), stats.budget ? ' / ' + number(stats.budget) : '', ' Tokens'),
          button('刷新用量', refresh, 'dpa-plain', '刷新')),
        !!stats.budget && h('progress', { max: stats.budget, value: Math.min(used, stats.budget), 'aria-label': '今日已用' }),
        h('div', { className: 'dpa-metrics' }, display.map(([label, n]) =>
          h('div', { key: label }, label, h('strong', null, number(n))))),
        !!stats.estimated && h('p', null, '含预留或估算 ', number(stats.estimated), ' Tokens，', stats.unknown, ' 次未返回完整用量。'),
        field('每日 Token 预算', 'input', { type: 'number', min: 0, max: 100000000, step: 1,
          value: budget ?? stats.budget, onChange: e => change(e.target.value) }),
        h('div', { className: 'dpa-note' }, '填 0 不限额。仅统计本插件，同一 DSH 配置共享，按宿主本地日期重置。调用前先预留，实际用量以服务商为准。'))
    }

    const memoryMessages = {
      unavailable: '暂时无法连接记忆来源。上下文、改写和本地学习仍可使用。',
      unchanged: '这份偏好已经同步，无需再次写入。',
      conflict: '同名记忆已有其他内容、已停用或被修改，未覆盖。请在记忆来源中核对。',
      expired: '预览已失效，请重新预览。',
      disabled: '当前会话或来源不允许写入用户记忆。',
      busy: '正在同步，请稍后再试。',
      unconfirmed: '暂时无法确认写入结果，请先到记忆来源核对。',
      saved: '已同步并回读确认。可在用户记忆中查看「提示词输入偏好」。',
    }
    function MemoryPanel({ ctrl, state }) {
      const { memory, context, learn, profile } = state
      const [info, setInfo] = React.useState(null)
      const [note, notify] = React.useState('')
      const [preview, setPreview] = React.useState(null)
      const [operation, setOperation] = React.useState('')
      const [refresh, reload] = React.useState(0)
      const pending = React.useRef(null)
      const style = learned(profile)
      async function request(action) {
        pending.current?.abort()
        const task = pending.current = new AbortController()
        const timer = setTimeout(() => task.abort(), 6500)
        const status = action === 'status'
        setOperation(action)
        setPreview(null)
        notify('')
        try {
          const body = { action, sessionId: ctrl.sessionId, ...memory }
          if (!context) { body.user = false; body.project = false }
          if (!status) body.style = style
          if (action === 'sync') body.confirmation = preview?.confirmation
          const response = await sendRequest(memoryUrl, {
            method: 'POST', signal: task.signal, headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body),
          })
          const data = await response.json()
          if (pending.current !== task) return
          if (!response.ok || !data?.status) throw Error()
          if (status) setInfo(data)
          else if (data.status === 'preview') setPreview(data)
          else {
            notify(memoryMessages[data.status] ?? '暂时无法同步，请重新预览。')
            if (data.status === 'saved') {
              // Refresh availability without dropping the read-back acknowledgement.
              const response = await sendRequest(memoryUrl, {
                method: 'POST', signal: task.signal, headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ action: 'status', sessionId: ctrl.sessionId, ...memory }),
              }).catch(() => null)
              const latest = await response?.json().catch(() => null)
              if (pending.current === task && latest?.status === 'ok') setInfo(latest)
            }
          }
        } catch {
          if (pending.current !== task) return
          if (status) setInfo({ status: 'unavailable' })
          else notify(action === 'sync' ? memoryMessages.unconfirmed : memoryMessages.unavailable)
        } finally {
          clearTimeout(timer)
          if (pending.current === task) setOperation('')
        }
      }
      React.useEffect(() => {
        void request('status')
        return () => { pending.current?.abort(); pending.current = null }
      }, [ctrl, refresh, memory, context, learn, profile])
      const ready = info?.status === 'ok'
      const paired = ready && memory.source === info.source
      const granted = !info || paired ? memory : noMemory
      const writing = operation === 'sync'
      const canSync = granted.user && info?.writable && context && learn
      const count = key => paired && context && granted[key] && info?.counts?.[key] !== undefined
        ? ' · 可用 ' + info.counts[key] + ' 条' : ''
      function control(title, key, allowed, hint) {
        const checked = granted[key]
        return option(title, checked, () => {
          const next = { ...granted, source: info.source, [key]: !checked }
          if (!next.user) next.sync = false
          ctrl.saveMemory(next)
        }, hint + count(key), !info || writing || (!checked && (!ready || !allowed)))
      }
      const message = !info ? '正在检查可用来源…'
        : !ready ? '未连接兼容来源。改写和补全仍可使用所选模型，学习统计保存在本机。'
          : info.mode === 'off' ? '本会话已关闭记忆，读取和同步均已暂停。'
            : !context ? '「结合当前会话」已关闭，记忆读取和同步均已暂停。'
              : info.mode === 'workspace' ? '本会话仅使用当前工作区，用户记忆和同步已暂停。'
                : !paired && memory.source ? '来源已变化，原授权不会沿用。请重新选择范围。'
                  : '启用后，所选模型可收到相关记忆摘要。每级最多 2 条，共 480 字符以内。'
      return h('div', { className: 'dpa-memory' },
        h('div', { className: 'dpa-row' },
          h('strong', null, ready ? info.label : '未使用外部记忆'),
          ready && h('span', { className: 'dpa-mode' }, info.mode === 'off' ? '已暂停' :
            info.mode === 'workspace' ? '仅当前项目' : info.writable ? '可手动同步' : '只读'),
          h('button', { type: 'button', className: 'dpa-plain', disabled: !!operation,
            onClick: () => reload(refresh + 1) }, '刷新记忆')),
        h('div', { className: 'dpa-memory-hint', role: 'status' }, message),
        control('复用用户记忆', 'user', context && info?.userEnabled, '跨项目参考表达习惯，如语言和语气'),
        control('复用项目记忆', 'project', context && info?.projectEnabled, '只参考当前项目中与输入相关的摘要'),
        control('同步学习偏好', 'sync', canSync, !info?.writable ? '当前来源不支持写入用户记忆' :
          !learn ? '请先在「常用」开启学习输入偏好' : !granted.user ? '请先开启复用用户记忆' : '预览并确认后才写入，不会自动同步'),
        ready && !context && h('div', null, '可在「常用」中开启「结合当前会话」。'),
        granted.sync && canSync && h('div', { className: 'dpa-note' },
          preview ? h(React.Fragment, null,
            h('strong', null, preview.update ? '更新用户记忆 · 提示词输入偏好' : '新增用户记忆 · 提示词输入偏好'),
            h('div', { className: 'dpa-summary' }, preview.description),
            h('div', { className: 'dpa-actions' },
              button('取消同步', () => setPreview(null), 'dpa-plain', '取消同步'),
              button('确认写入', () => request('sync'), 'dpa-apply', '确认写入'))) :
          h('div', { className: 'dpa-row' },
            h('span', null, note || (writing ? '正在同步…' : Object.keys(style).length
              ? '只写入风格摘要。清空本地统计不会删除已同步的记忆。'
              : '采纳至少 3 次并形成稳定偏好后可预览。')),
            !!Object.keys(style).length && h('button', { type: 'button', className: 'dpa-plain',
              disabled: !!operation, onClick: () => request('preview') }, '预览同步'))),
        info && !paired && memory.source && h('div', { className: 'dpa-note' },
          button('撤销记忆授权', () => ctrl.saveMemory(noMemory), 'dpa-plain', '撤销记忆授权')))
    }

    function Settings({ ctrl, state }) {
      const { auto, tab, context, learn, profile, options, saveError } = state
      const [page, select] = React.useState(0)
      const [edits, edit] = React.useState({})
      const [budget, setBudget] = React.useState(null)
      const [stats, setStats] = React.useState(null)
      const [notice, notify] = React.useState('')
      const [busy, setBusy] = React.useState(false)
      const [failed, fail] = React.useState(false)
      const pending = React.useRef(null)
      const directory = ctrl.directory
      const selection = React.useSyncExternalStore(fn => directory.subscribe(fn), () => directory.getSnapshot())
      const route = routeFor(selection)
      const current = { ...options, terms: options.terms.join('\n'), ...edits }
      const input = (name, convert = String) => ({
        value: current[name],
        onChange: e => { edit({ ...edits, [name]: convert(e.target.value) }); notify('') },
      })
      async function usage(value) {
        pending.current?.abort()
        const task = pending.current = new AbortController()
        const timer = setTimeout(() => task.abort(), 8000)
        fail(false)
        try {
          const res = await sendRequest(usageUrl, { signal: task.signal, ...(value === undefined ? { method: 'GET' } :
            { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ budget: value }) }) })
          const data = await res.json()
          if (!res.ok || !data?.stats) throw Error()
          if (pending.current !== task) return false
          setStats(data.stats)
          return true
        } catch {
          if (pending.current === task) fail(true)
          return false
        } finally { clearTimeout(timer) }
      }
      React.useEffect(() => { void usage(); return () => pending.current?.abort() }, [])
      async function save() {
        if (busy) return
        const terms = [...new Set(current.terms.split(/\r?\n/).map(t => t.trim()).filter(Boolean))]
        const updated = { ...current, rules: current.rules.trim(), terms }
        if (!parseOptions(updated)) return notify('请检查规则和术语的长度及数量。')
        if (budget !== null && (!/^\d+$/.test(budget) || Number(budget) > 100000000))
          return notify('预算需为 0 至 100000000 的整数。')
        if (Object.keys(edits).length && !ctrl.saveOptions(updated)) return notify('请检查本地存储。')
        edit({})
        if (budget !== null) {
          setBusy(true)
          const ok = await usage(Number(budget))
          setBusy(false)
          if (!ok) return notify('预算未保存，请重试。')
          setBudget(null)
        }
        notify('已保存')
      }
      const descriptors = { polite: '礼貌', direct: '直接', short: '简短', normal: '常规篇幅', full: '保留句末标点', plain: '省略句末标点' }
      const style = Object.values(learned(profile)).map(k => descriptors[k]).join('、')
      return h('div', { className: 'dpa-settings' },
        h('nav', { 'aria-label': '提示词设置分类' }, ['常用', '规则与偏好', '用量与预算', '记忆'].map((label, i) =>
          h('button', { type: 'button', key: i, 'aria-pressed': page === i, onClick: () => select(i) }, label))),
        h('div', { className: 'dpa-scroll' }, h('fieldset', { disabled: busy },
          page === 0 && h(React.Fragment, null,
            option('全局自动预览', auto, ctrl.toggleAuto, '回答结束后自动预测下一句。输入满 2 字可续写，满 6 字可预览优化结果。'),
            option('智能降低打扰', state.adaptive, ctrl.toggleAdaptive, tab
              ? '2 分钟内按 Esc 或点「保留原文」两次后仅续写，三次后暂停 5 分钟。只影响本会话的自动建议。'
              : '2 分钟内按 Esc 或点「保留原文」两次后，暂停本会话自动优化 5 分钟。', !auto),
            state.quiet !== 'normal' && h('div', { className: 'dpa-row dpa-quiet' },
              state.quiet === 'tail' ? '暂时只显示灰字' : '自动建议已暂停',
              button('恢复自动', ctrl.resume, 'dpa-plain', '恢复自动')),
            option('Tab 智能补全', tab, ctrl.toggleTab, '跟着灰字输入，Tab 只补剩余内容。空框按 Tab 可手动预测，Esc 忽略。'),
            option('结合当前会话', context, ctrl.toggleContext, '最多参考 6 条正文。关闭后暂停引用记忆和空框预测。优化选区始终不带对话和记忆。'),
            option('学习输入偏好', learn, ctrl.toggleLearn, '只记录采纳统计。可在「规则与偏好」中查看或清空。'),
            h('div', { className: 'dpa-fields' },
              field('候选数量', 'select', input('count', Number), [1, 2, 3].map(n => choice(n, '最多 ' + n + ' 条'))),
              field('停笔延迟', 'select', input('delay', Number), [800, 1200, 1800, 2500, 4000].map(n => choice(n, n / 1000 + ' 秒')))),
            h('div', { className: 'dpa-note' },
              h('strong', { className: 'dpa-reference' }, route ? '当前会话 · ' + selectedLabel(selection, route)
                : switching(selection) ? messages.switching : messages.unavailable),
              h('div', null, '优化、空框联想和续写都使用当前会话的模型和账号。草稿和启用的上下文会发给该模型，空框联想也可能计费。'))),
          page === 1 && h(React.Fragment, null,
            field('自定义优化规则', 'textarea', { ...input('rules'), rows: 2, maxLength: 600,
              placeholder: '例如，日常提问保留我的语气，写工作总结时用正式、简练的自然段。最多 600 字。' }),
            field('保护术语', 'textarea', { ...input('terms'), rows: 2, placeholder: '每行一个，最多 32 个，每个不超过 64 字。' }),
            h('div', null, '规则和术语保存在本机并随相关请求发给模型。请勿填写密钥或私人信息。'),
            h('div', { className: 'dpa-learning dpa-note' },
              h('div', { className: 'dpa-row' },
                h('strong', null, learn ? '偏好学习中' : '偏好学习已关闭'),
                h('span', null, '已采纳 ', profile.accepted, ' 次 / 展示 ', profile.shown, ' 次',
                  profile.shown ? ' · ' + Math.round(profile.accepted / profile.shown * 100) + '%' : ''),
                button('清空学习记录', () => { ctrl.clearProfile(); notify('') }, 'dpa-plain', '清空学习记录')),
              style || '采纳至少 3 次后，根据稳定偏好调整语气、篇幅和标点。')),
          page === 3 && h(MemoryPanel, { ctrl, state }),
          page === 2 && h(Usage, { stats, budget, error: failed, refresh: () => usage(),
            change: n => { setBudget(n); notify('') } }))),
        h('div', { className: 'dpa-row dpa-footer' },
          h('span', { className: 'dpa-saved', role: 'status' },
            saveError ? '未能保存，请检查本地存储权限。' : busy ? '正在保存…' : notice ||
            (failed && page === 2 ? '用量读取失败，请重试。' : page === 3 ? '记忆开关即时生效。' : '开关即时生效，其余更改请保存。')),
          page === 3 && !Object.keys(edits).length && budget === null ? button('完成', ctrl.close, 'dpa-apply', '完成') :
          button('保存设置', save, 'dpa-apply', '保存设置')))
    }
    // A bounded longest common subsequence keeps edits readable on short prompts.
    // Large changes use a single replacement between the shared prefix and suffix.
    function diffParts(original, result) {
      const left = Array.from(original), right = Array.from(result)
      const parts = []
      function add(tag, text) {
        if (!text) return
        if (parts.at(-1)?.tag === tag) parts.at(-1).text += text
        else parts.push({ tag, text })
      }
      let i = 0, end = 0
      while (i < left.length && left[i] === right[i]) i++
      while (end < Math.min(left.length, right.length) - i && left.at(-end - 1) === right.at(-end - 1)) end++
      add('span', left.slice(0, i).join(''))
      const a = left.slice(i, left.length - end), b = right.slice(i, right.length - end)
      if (!a.length || !b.length || a.length * b.length > 200000) {
        add('del', a.join(''))
        add('ins', b.join(''))
      } else {
        const lcs = Array.from({ length: a.length + 1 }, () => new Uint16Array(b.length + 1))
        for (let x = a.length - 1; x >= 0; x--) for (let y = b.length - 1; y >= 0; y--) {
          lcs[x][y] = a[x] === b[y] ? 1 + lcs[x + 1][y + 1] : Math.max(lcs[x + 1][y], lcs[x][y + 1])
        }
        let x = 0, y = 0
        while (x < a.length || y < b.length) {
          if (a[x] === b[y]) { add('span', a[x++]); y++ }
          else if (y === b.length || (x < a.length && lcs[x + 1][y] >= lcs[x][y + 1])) add('del', a[x++])
          else add('ins', b[y++])
        }
      }
      add('span', left.slice(left.length - end).join(''))
      return parts
    }
    // Highlight standalone section labels without parsing markup or replacing
    // any whitespace. Copying the preview should yield the exact accepted text.
    function cleanPreview(text) {
      return text.split(/^(【\p{Script=Han}{1,20}】|\[\p{L}[\p{L}\p{M} &/-]{0,39}\])$/mu)
        .map((part, i) => i % 2 ? h('strong', { key: i }, part) : part)
    }
    const reviewLabels = { assignment: '人员分工', audience: '读者与内容', quantity: '数量与对象',
      time: '时间安排', object: '操作对象', order: '先后顺序', condition: '条件分支', question: '提问意图',
      action: '操作或授权', limit: '限制或否定', literal: '引文、代码或链接', term: '受保护的术语', length: '内容篇幅' }
    function reviewText(review) {
      if (!review) return messages.changed
      const rows = review.changes ?? (review.counts ? [{ key: '数量', ...review.counts }] : [])
      return h('div', { className: 'dpa-review' },
        h('strong', null, (reviewLabels[review.kind] || '原意') + '可能有变，已保留原文。'),
        ...(rows.length ? [h('div', { key: 'labels', className: 'dpa-reference' },
          h('span', null, '核对项'), h('span', null, '原文'), h('span', null, '改写'))] : []),
        ...rows.slice(0, 8).map(({ key, before, after }, index) =>
          h('div', { key: index }, h('bdi', null, key), h('bdi', null, before || '未指定'),
            h('bdi', null, after || '未找到对应内容'))))
    }
    function Preview({ optimizer: ctrl, inputActions }) {
      const state = React.useSyncExternalStore(ctrl.subscribe, ctrl.get)
      const { status, intent, text, original, inline, cached, diff, span, offer, expanded, review } = state
      if (status === 'idle' || status === 'ghost' || (status === 'loading' && inline)) return null
      const settings = status === 'setup'
      const ready = status === 'ready'
      const busy = status === 'loading'
      const toggle = diff ? '查看成稿' : '查看差异'
      return h('section', { className: 'dpa-panel', 'aria-label': '提示词优化',
        onKeyDown: e => { if (e.key === 'Escape' && !e.isComposing && e.keyCode !== 229) { e.stopPropagation(); ctrl.dismiss() } } },
        h('div', { className: 'dpa-heading' },
          spark(), h('strong', null, review ? '原意核对' : span ? '选区优化' : ready ? '优化结果' : settings ? '提示词优化设置' : '提示词优化'),
          intent && h('span', { className: 'dpa-intent', title: intent }, cached ? '已复用 · ' : '意图 · ', intent),
          state.restored && h('span', { className: 'dpa-intent' }, '已恢复原分工'),
          !ready && h('span', { style: { flex: 1 } }),
          ready && h('div', { className: 'dpa-actions' },
            button(toggle, ctrl.toggleDiff, 'dpa-plain', toggle),
            button('保留原文', () => ctrl.dismiss(offer), 'dpa-plain', '保留原文'),
            button(span ? '替换选区' : '采用优化结果', () => ctrl.adopt(inputActions, false, offer), 'dpa-apply', span ? '替换选区' : '采用')),
          review && button('保留原文', () => ctrl.dismiss(offer), 'dpa-plain', '保留原文'),
          review?.repaired && button('恢复原分工', () => ctrl.restore(offer), 'dpa-apply', '恢复原分工'),
          busy && button('取消本次优化', ctrl.close, 'dpa-plain', '取消'),
          status === 'budget' && button('打开设置', ctrl.settings, 'dpa-plain', '打开设置'),
          !ready && !busy && !review && button('关闭', ctrl.close, 'dpa-close', icon('m6 6 12 12M18 6 6 18'))),
        (state.routeLabel || state.reference) && h('span', { className: 'dpa-reference' },
          [state.routeLabel, state.reference, span && '仅选区 · 未引用对话或记忆'].filter(Boolean).join(' · ')),
        settings ? h(Settings, { ctrl, state }) :
        h('div', { key: diff ? 'diff' : status, role: 'status', className: ready ? 'dpa-suggestion' + (diff ? ' dpa-diff' : '') : 'dpa-info', dir: 'auto' },
          !ready ? status === 'changed' ? reviewText(review) : messages[status] : !diff ? cleanPreview(text) :
            diffParts(original, text).map(({ tag, text }, i) => h(tag, { key: i }, text))),
        expanded && h('div', { className: 'dpa-detail' },
          h('span', null, '原文后补充'), h('span', null, state.detail),
          button('只补一句', () => ctrl.adopt(inputActions, false, offer, true), 'dpa-plain', '只补一句')))
    }
    const css = `
    [data-composer-input][data-dpa-ghost]:not([data-composer-composing]):empty::after,
    [data-composer-input][data-dpa-ghost]:not([data-composer-composing]) p:last-child::after{content:var(--dpa-suffix);color:var(--dsw-alias-label-caption,#969da7);pointer-events:none;user-select:none}
    [data-composer-input][data-dpa-ghost] p:last-child>br:only-child{display:none}
    [data-composer-input][data-dpa-ghost]+[data-composer-placeholder]{visibility:hidden}
    .dpa-tools,.dpa-panel{--accent:var(--dsw-alias-state-business-primary,#3656cf);--secondary:var(--dsw-alias-label-secondary,#626975);--hover:var(--dsw-alias-interactive-bg-hover,#8882);--border:var(--dsw-alias-border-l2,#8884);font-size:13px;line-height:20px;font-weight:500;color:var(--secondary)}
    .dpa-tools{display:inline-flex;flex:none;align-items:center;border-radius:9px}
    .dpa-tools[data-on="true"]{color:var(--accent);background:color-mix(in srgb,var(--accent) 9%,transparent)}
    :is(.dpa-tools,.dpa-panel) button{display:inline-flex;flex:none;align-items:center;justify-content:center;gap:4px;cursor:pointer;border:0;outline-offset:2px;height:28px;padding:0 8px;border-radius:8px;font:inherit;font-size:13px;font-weight:500;line-height:20px;color:inherit;background:transparent;white-space:nowrap}
    :is(.dpa-tools,.dpa-panel) button:hover{background:var(--hover)}
    .dpa-tools .dpa-start{padding:0 4px}.dpa-tools .dpa-options{width:19px;padding:0}
    .dpa-tools .dpa-accept{padding:0 3px 0 5px;font-size:12px}
    .dpa-accept kbd{border:1px solid currentColor;border-radius:4px;padding:0 3px;font:500 11px/16px system-ui}
    .dpa-panel{box-sizing:border-box;flex:none;display:flex;flex-direction:column;gap:7px;margin:0 auto;width:calc(100% - 2 * var(--dsh-composer-side-clearance,16px));max-width:var(--dsh-composer-card-max-width,840px);padding:10px 14px 12px;border-radius:16px;border:1px solid var(--border);background:var(--dsw-specific-menu,Canvas);box-shadow:0 2px 8px #00000008;font-size:13px;line-height:20px}
    .dpa-heading{display:flex;align-items:center;min-width:0;flex-wrap:wrap;gap:6px}
    .dpa-actions{display:flex;flex-wrap:wrap;gap:4px;margin-inline-start:auto}
    .dpa-heading>svg{flex:none;color:var(--accent)}
    .dpa-heading strong{flex:none;color:var(--dsw-alias-label-primary,CanvasText);font-weight:600}
    .dpa-intent{flex:1 1 96px;margin-inline-start:6px;overflow:hidden;white-space:nowrap;text-overflow:ellipsis}
    .dpa-panel .dpa-close{width:26px;padding:0}
    .dpa-panel .dpa-apply{background:var(--dsw-alias-button-info-fill,var(--accent));color:var(--dsw-alias-label-on-color,#fff);padding:0 14px}
    .dpa-panel .dpa-apply:hover{background:var(--dsw-alias-button-info-hover,var(--accent))}
    .dpa-suggestion{white-space:pre-wrap;overflow:auto;max-height:min(38vh,380px);overscroll-behavior:contain;overflow-wrap:anywhere;user-select:text;color:var(--dsw-alias-label-primary,CanvasText);font-size:14px;font-weight:400;line-height:1.65}
    .dpa-suggestion strong{font-weight:600}
    .dpa-detail,.dpa-review>div{align-items:baseline;gap:6px 12px;overflow-wrap:anywhere}
    .dpa-detail{display:flex;border-top:1px solid var(--border);padding-top:7px;flex-wrap:wrap}
    .dpa-detail span:first-child{font-size:12px}
    .dpa-detail span:nth-child(2){flex:1 1 160px;color:var(--dsw-alias-label-primary,CanvasText)}
    .dpa-review{display:grid;gap:5px}
    .dpa-review strong{color:var(--dsw-alias-label-primary,CanvasText)}
    .dpa-review>div{display:grid;grid-template-columns:minmax(4em,1fr) 2fr 2fr;font-weight:400}
    .dpa-review bdi:first-child{font-weight:600}
    .dpa-review bdi:last-child{background:#e693261c;border-radius:4px;padding-inline:4px;justify-self:start}
    .dpa-quiet{background:var(--hover);border-radius:8px;padding:2px 8px;margin-bottom:6px}
    .dpa-pager{display:inline-flex;align-items:center;font-size:11px;font-variant-numeric:tabular-nums}
    .dpa-tools .dpa-pager button{padding:0;width:18px}
    .dpa-diff del{background:#ec575321;text-decoration:line-through;text-decoration-color:#e45d52}
    .dpa-diff ins{background:#18b58022;text-decoration:underline;text-decoration-color:#1da879;text-underline-offset:3px}
    .dpa-panel{max-height:60vh;overflow-y:auto;overscroll-behavior:contain}
    .dpa-settings{border-top:1px solid var(--border);font-size:12px;display:flex;flex-direction:column;min-height:0}
    .dpa-heading,.dpa-settings nav,.dpa-footer{flex:none}
    .dpa-settings .dpa-scroll{min-height:0;overflow:auto;overscroll-behavior:contain;scroll-padding:4px;padding:2px 3px;margin:-2px -3px}
    .dpa-settings nav{display:flex;gap:4px;margin:8px 0 12px;flex-wrap:wrap}
    .dpa-settings nav [aria-pressed=true]{background:color-mix(in srgb,var(--accent) 10%,transparent);color:var(--accent)}
    .dpa-settings fieldset{border:none;padding:0;margin:0;min-width:0}
    .dpa-settings label{display:flex;align-items:center;gap:6px;cursor:pointer;font-size:13px;margin-bottom:4px;color:var(--dsw-alias-label-primary,CanvasText)}
    .dpa-option{display:flex;flex-wrap:wrap;align-items:baseline;gap:0 14px;margin-bottom:5px}
    .dpa-option label{min-width:116px}.dpa-option span{flex:1 1 260px}
    .dpa-note,.dpa-footer{border-top:1px solid var(--border);padding-top:7px;margin-top:8px}
    .dpa-settings input[type=checkbox]{appearance:auto;accent-color:var(--accent);margin:0;width:14px;height:14px}
    .dpa-settings strong{font-weight:600;color:var(--dsw-alias-label-primary,CanvasText)}
    .dpa-fields{display:flex;flex-wrap:wrap;gap:0 12px}
    .dpa-settings .dpa-field{flex:1 1 88px;flex-direction:column;align-items:stretch;gap:3px;min-width:0;margin:6px 0}
    .dpa-field :is(select,textarea,input){min-width:0;box-sizing:border-box;width:100%;padding:5px 8px;font:inherit;line-height:18px;color:inherit;border:1px solid var(--border);border-radius:8px;background:var(--dsw-specific-menu,Canvas);outline-offset:1px;outline-color:var(--accent);user-select:text}
    .dpa-field select{height:32px;cursor:pointer;appearance:auto;text-overflow:ellipsis}
    .dpa-field textarea{resize:vertical;max-height:120px}
    .dpa-row{display:flex;flex-wrap:wrap;gap:4px 10px;align-items:center;justify-content:space-between}
    .dpa-panel .dpa-plain{color:var(--accent);font-size:12px}
    .dpa-reference{font-size:12px;line-height:16px;color:var(--secondary);overflow-wrap:anywhere}
    .dpa-memory .dpa-row{justify-content:flex-start}.dpa-memory .dpa-row button{margin-left:auto}
    .dpa-memory-hint{margin:4px 0 12px}.dpa-memory .dpa-option label:has(:disabled){opacity:.65;cursor:default}
    .dpa-memory .dpa-mode{font-size:11px;background:color-mix(in srgb,var(--accent) 9%,transparent);color:var(--accent);padding:0 7px;border-radius:6px}
    .dpa-summary{padding:8px 10px;margin:5px 0;border-radius:8px;background:var(--hover);user-select:text;overflow-wrap:anywhere}
    .dpa-actions{display:flex;gap:6px;justify-content:flex-end}.dpa-memory button:disabled{opacity:.6;cursor:default}
    .dpa-usage progress{width:100%;accent-color:var(--accent);height:7px}
    .dpa-metrics{display:grid;grid-template-columns:repeat(auto-fit,minmax(70px,1fr));gap:6px;margin:8px 0}
    .dpa-metrics div{padding:6px 10px;background:color-mix(in srgb,var(--accent) 5%,transparent);border-radius:9px}
    .dpa-metrics strong{display:block;font-size:16px;line-height:24px;overflow-wrap:anywhere;font-variant-numeric:tabular-nums}
    @container (max-width:560px){
      .dpa-tools .dpa-start span:not([data-compact]){display:none}
      .dpa-tools[data-compact] .dpa-start svg{display:none}
      .dpa-tools .dpa-start span[data-compact]{font-size:0}
      .dpa-tools .dpa-start span[data-compact]::after{content:attr(data-compact);font-size:12px}
    }
    @media(max-width:520px){.dpa-heading{flex-wrap:wrap}.dpa-intent{order:2;flex-basis:100%;margin:0}.dpa-panel{padding:8px 10px}}
    `
    return {
      name: 'prompt-assist',
      inject: ['slots', 'sessions', 'modelDirectories', 'uiConversation'],
      apply(ctx) {
        const preference = createPreference(ctx)
        const controllers = new WeakMap()
        function inject(sessionId) {
          const scope = ctx.sessions.scope(sessionId)
          const shell = scope.get('conversation').input.for(scope)
          if (!controllers.has(shell) || controllers.get(shell).sessionId !== sessionId) {
            const directory = ctx.modelDirectories.directoryFor(sessionId).store
            controllers.set(shell, createController(shell, directory, preference, ctx.uiConversation?.userText, sessionId))
          }
          return { optimizer: controllers.get(shell) }
        }
        ctx.effect(() => {
          const style = document.createElement('style')
          style.textContent = css
          document.head.appendChild(style)
          return () => style.remove()
        })
        for (const [name, Component] of [['conversation.input.left', Toolbar], ['conversation.input.dock', Preview]]) {
          ctx.slots.inject(name, () => ctx.slots.register({ name, id: 'prompt-assist', order: 80, inject }, Component))
        }
      },
    }
  },
})
