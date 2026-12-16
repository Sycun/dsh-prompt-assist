// Loaded directly by the DSH Web / Desktop module loader. No bundled React copy.
window.__ModuleLoader__.load({
  id: 'dsh-prompt-assist',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const url = new URL('/api/dsh-prompt-assist/preview', document.baseURI).href
    const messages = {
      setup: '在任一会话更改下方设置，其他会话同步生效，重启后保留。',
      uncertain: '暂时无法判断下一步。可以先写几个字，再试试续写。',
      loading: '正在识别意图并整理表达…',
      keep: '建议保留原文。当前表述已清楚，或需要更多上下文才能改写。',
      changed: '改写可能改变原意或遗漏关键内容，已保留原文。',
      input: '仅支持 1 至 4000 个字符的普通文本。请检查草稿内容。',
      rich: '含附件、引用或命令的草稿不参与优化，以免丢失内容。',
      locked: '输入框暂时不可编辑，原文已保留。',
      model: '模型调用失败。请检查当前模型和账号状态，或稍后重试。',
      unavailable: '请先在输入框选择可用的模型。',
      timeout: '优化超时，已保留原文。',
      invalid: '模型返回的格式不符合要求，已保留原文。',
      incomplete: '模型返回的内容不完整，已保留原文。',
      stale: '草稿已变更，本次建议已失效。',
      offline: '无法连接提示词优化服务，请检查插件是否启用。',
    }

    function routeFor(directory) {
      const { current, routable, pending } = directory.getSnapshot()
      if (!routable || pending || !current?.model || !current.provider) return null
      return { provider: current.provider, model: current.model }
    }

    function blocked(shell, input, allowEmpty = false) {
      if (input.phase !== 'plain' || input.attachmentIds.length || input.occurrences.length
          || shell.draftSnapshot?.quotes?.length || /^\s*[/!]/.test(input.draft)) return 'rich'
      if (!allowEmpty && !input.draft.trim()) return 'setup'
      if (input.draft.length > 4000) return 'input'
      if (!shell.canInsertReferences()) return 'locked'
      return null
    }

    // Only project the active session's loaded chat when making a request.
    // No pending items, tool turns, reasoning, images, or session metadata.
    function historyFor(nodes, registry) {
      const rows = []
      let room = 5000
      const evaluate = registry?.createEvaluator()
      for (let i = nodes.length - 1; i >= 0 && rows.length < 6 && room > 0 && i >= nodes.length - 60; i--) {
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
        const excerpt = text.slice(0, Math.min(room, 1000)).replace(/[\uD800-\uDBFF]$/, '').trimEnd()
        if (excerpt) { rows.unshift({ role, text: excerpt }); room -= excerpt.length }
      }
      return rows
    }

    // Preserve the original auto-preview preference across upgrades.
    function createPreference(ctx) {
      const keys = { auto: 'autoPreview.v1', tab: 'tab.v1', context: 'context.v1' }
      const key = name => 'dsh-prompt-assist.' + keys[name]
      const observers = new Set()
      function read(name) {
        try {
          const raw = window.localStorage.getItem(key(name))
          return raw === null ? name !== 'auto' : raw === 'true'
        } catch { return false }
      }
      let value = { auto: read('auto'), tab: read('tab'), context: read('context'), saveError: false }
      function update(changes) {
        value = { ...value, ...changes }
        for (const notify of observers) notify()
      }
      function onStorage(event) {
        for (const name of Object.keys(keys)) {
          if (event.key === key(name) || event.key === null) update({ [name]: read(name) })
        }
      }
      ctx.effect(() => {
        window.addEventListener('storage', onStorage)
        return () => window.removeEventListener('storage', onStorage)
      })
      return {
        get: () => value,
        subscribe(fn) {
          observers.add(fn)
          return () => observers.delete(fn)
        },
        set(name, enabled) {
          try { window.localStorage.setItem(key(name), String(enabled)) }
          catch { return update({ [name]: false, saveError: true }) }
          update({ [name]: enabled, saveError: false })
        },
      }
    }

    function createController(shell, directory, preference, registry) {
      let snapshot = { status: 'idle', ...preference.get() }
      const listeners = new Set()
      let detach, timer, active, lastInput, lastRoute, editor, actions
      let nodes = []
      let editing = false
      const get = () => snapshot
      function publish() { for (const notify of listeners) notify() }
      function show(status, extra = {}) {
        snapshot = { status, ...extra, ...preference.get() }
        if (editor) {
          if (snapshot.suffix) {
            editor.style.setProperty('--dpa-suffix', JSON.stringify(snapshot.suffix))
            editor.setAttribute('data-dpa-ghost', '')
          } else {
            editor.removeAttribute('data-dpa-ghost')
            editor.style.removeProperty('--dpa-suffix')
          }
        }
        publish()
      }
      function cancel() {
        clearTimeout(timer)
        active?.abort()
        active = undefined
      }
      function close() { cancel(); show('idle') }
      function refreshPreference() {
        const pref = preference.get()
        if (!pref.auto) clearTimeout(timer)
        if (snapshot.status !== 'setup' && (
            (!pref.auto && snapshot.automatic) || pref.context !== snapshot.context ||
            (!pref.tab && snapshot.inline))) return close()
        snapshot = { ...snapshot, ...pref }
        publish()
      }
      function atEnd(input) {
        if (!editor || document.activeElement !== editor || !editor.isContentEditable ||
            editor.hasAttribute('data-composer-composing') || editor.hasAttribute('aria-activedescendant') ||
            editor.style.getPropertyValue('--dsh-composer-hint') ||
            (shell.editor && shell.editor.getRootElement() !== editor)) return false
        const span = actions.captureInsertion()
        return span.draftRev === input.draftRev && span.start === span.end && span.end === input.draft.length
      }
      function schedule() {
        if (!snapshot.auto || editing || document.hidden || !lastRoute ||
            lastInput.draft.trim().length < (snapshot.tab && editor ? 2 : 6) || blocked(shell, lastInput)) return
        timer = setTimeout(() => {
          if (snapshot.auto && !document.hidden && document.hasFocus() &&
              !editor?.hasAttribute('data-composer-composing')) void run(true)
        }, 2500)
      }
      function sync() {
        const input = shell.state.getSnapshot()
        const route = routeFor(directory)
        const changed = input.draftRev !== lastInput.draftRev || input.draft !== lastInput.draft
        const sameRoute = route?.provider === lastRoute?.provider && route?.model === lastRoute?.model
        const reset = changed || !sameRoute || input.phase !== lastInput.phase
          || input.attachmentIds.length !== lastInput.attachmentIds.length
          || input.occurrences.length !== lastInput.occurrences.length
        lastInput = input
        lastRoute = route
        if (!reset) return
        close()
        if (changed && sameRoute) schedule()
      }
      function hide() {
        if (document.hidden) close()
      }
      function subscribe(notify) {
        if (!listeners.size) {
          lastInput = shell.state.getSnapshot()
          lastRoute = routeFor(directory)
          const stopDraft = shell.state.subscribe(sync)
          const stopModel = directory.subscribe(sync)
          const stopPreference = preference.subscribe(refreshPreference)
          refreshPreference()
          document.addEventListener('visibilitychange', hide)
          detach = () => {
            stopDraft()
            stopModel()
            stopPreference()
            document.removeEventListener('visibilitychange', hide)
          }
        }
        listeners.add(notify)
        return () => {
          listeners.delete(notify)
          if (listeners.size) return
          detach()
          close()
          lastInput = lastRoute = undefined
        }
      }
      function setNodes(current) {
        const next = current ?? []
        if (snapshot.context && (snapshot.inline || snapshot.status === 'ready' || active)
            && (nodes.length !== next.length || nodes.at(-1)?.messageId !== next.at(-1)?.messageId)) close()
        nodes = next
      }
      async function run(automatic = false, nextHistory) {
        const input = shell.state.getSnapshot()
        const route = routeFor(directory)
        const next = !!nextHistory
        const reason = blocked(shell, input, next) || (!route && 'unavailable')
        if (reason) {
          if (!automatic) { cancel(); show(reason) }
          return
        }
        const inline = next || (automatic && snapshot.tab && atEnd(input))
        const short = input.draft.trim().length < 6
        if (automatic && !inline && short) return
        const mode = next ? 'next' : inline ? (short ? 'complete' : 'both') : 'rewrite'
        const history = nextHistory ?? (snapshot.context ? historyFor(nodes, registry) : [])
        const body = { ...route, draft: input.draft }
        if (mode !== 'rewrite') body.mode = mode
        if (history.length) body.history = history
        cancel()
        const task = new AbortController()
        active = task
        show('loading', { automatic, inline, next })
        const timeout = setTimeout(() => {
          if (active === task) { cancel(); show('timeout') }
        }, next || mode === 'complete' ? 15000 : 38000)
        try {
          const send = globalThis.__DSH_TRANSPORT__?.fetch ?? globalThis.fetch.bind(globalThis)
          const response = await send(url, {
            method: 'POST', headers: { 'content-type': 'application/json' },
            signal: task.signal, body: JSON.stringify(body),
          })
          const data = await response.json()
          if (active !== task || task.signal.aborted) return
          sync()
          if (active !== task) return
          const valid = response.ok && (data?.status === 'ready' || data?.status === 'keep')
          const suffix = valid && inline && atEnd(input) && typeof data.suffix === 'string' &&
            data.suffix.trim() && data.suffix.length <= 160 && !/[\r\n\t]/.test(data.suffix) ? data.suffix : null
          const extra = { automatic, inline: !!suffix, suffix, rev: input.draftRev }
          if (valid && data.status === 'ready' && mode !== 'next' && mode !== 'complete' &&
              typeof data.rewrite === 'string' && data.rewrite.trim() && typeof data.intent === 'string') {
            show('ready', { ...extra, intent: data.intent, text: data.rewrite })
          } else if (suffix) {
            show('ghost', extra)
          } else if (valid && next) {
            show('uncertain')
          } else if (valid && automatic && inline) {
            show('idle')
          } else if (valid && typeof data.intent === 'string') {
            show('keep', { intent: data.intent })
          } else {
            show(Object.hasOwn(messages, data?.status) ? data.status : 'invalid')
          }
        } catch {
          if (active === task) show('offline')
        } finally {
          clearTimeout(timeout)
          if (active === task) active = undefined
        }
      }
      function adopt(target, append = false) {
        const preview = snapshot
        if (append ? !preview.suffix : preview.status !== 'ready') return
        const input = shell.state.getSnapshot()
        if (blocked(shell, input, append) || input.draftRev !== preview.rev ||
            (append && !atEnd(input))) return show('stale')
        editing = true
        try {
          const accepted = target.insertText(append ? preview.suffix : preview.text, {
            start: append ? input.draft.length : 0, end: input.draft.length, draftRev: preview.rev,
          })
          if (!accepted) return show('stale')
          close()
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
            e.shiftKey || e.ctrlKey || e.altKey || e.metaKey || !snapshot.tab ||
            editor.hasAttribute('data-composer-composing')) return
        if (e.key === 'Escape' && snapshot.inline) {
          e.preventDefault()
          e.stopPropagation()
          close()
          return
        }
        if (e.key !== 'Tab') return
        const input = shell.state.getSnapshot()
        if (!atEnd(input) || blocked(shell, input, true)) return
        if (snapshot.suffix || snapshot.next) {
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
          if (snapshot.inline && !atEnd(shell.state.getSnapshot())) dismissInline()
        }
        // Lexical can publish its caret after the browser's selectionchange.
        // Navigation must also dismiss the suggestion when that event races.
        function onNavigation(e) {
          if (e.key === 'ArrowLeft' || e.key === 'ArrowUp' || e.key === 'Home') dismissInline()
          else selection()
        }
        editor.addEventListener('keyup', onNavigation)
        editor.addEventListener('pointerup', selection)
        seat.addEventListener('keydown', keydown)
        editor.addEventListener('blur', dismissInline)
        editor.addEventListener('compositionstart', dismissInline)
        document.addEventListener('selectionchange', selection)
        return () => {
          editor.removeEventListener('keyup', onNavigation)
          editor.removeEventListener('pointerup', selection)
          seat.removeEventListener('keydown', keydown)
          editor.removeEventListener('blur', dismissInline)
          editor.removeEventListener('compositionstart', dismissInline)
          document.removeEventListener('selectionchange', selection)
          close()
          editor = actions = undefined
          nodes = []
        }
      }
      function toggle(name) {
        preference.set(name, !snapshot[name])
        show('setup')
        if (name === 'auto' && snapshot.auto) schedule()
      }
      function settings() {
        if (snapshot.status === 'setup') return close()
        cancel()
        show('setup')
      }
      return { get, subscribe, run, close, settings, toggleAuto: () => toggle('auto'),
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
        onClick: () => action() }, ...children)
    }
    function Toolbar({ optimizer: ctrl, inputActions, useConversation }) {
      const { status, auto, context, suffix, next, inline } = React.useSyncExternalStore(ctrl.subscribe, ctrl.get)
      const mount = React.useRef(null)
      const nodes = useConversation(s => context ? s.views.get('chat')?.legacy?.nodes : undefined)
      React.useLayoutEffect(() => ctrl.bind(mount.current?.closest('[data-composer-seat]'), inputActions),
        [ctrl, inputActions])
      React.useLayoutEffect(() => ctrl.setNodes(nodes), [ctrl, nodes, inputActions])
      const busy = status === 'loading'
      const action = busy ? ctrl.close : ctrl.run
      const label = busy ? next ? '预测中' : inline ? '思考中' : '取消' : auto ? '自动' : '优化'
      return h('span', { className: 'dpa-tools', ref: mount, 'data-on': auto || busy || !!suffix || status === 'ready' },
        suffix ? h('button', { type: 'button', className: 'dpa-accept',
          title: 'Tab 采纳灰字，Esc 忽略', 'aria-label': '采纳续写',
          onMouseDown: e => e.preventDefault(), onClick: () => ctrl.adopt(inputActions, true) },
          h('kbd', null, 'Tab'), '采纳') :
        button(busy ? '取消优化' : '优化提示词', action, 'dpa-start',
          spark(), h('span', { role: 'status' }, label)),
        button('提示词优化设置', ctrl.settings, 'dpa-options', icon('m6 9 6 6 6-6', 13)))
    }
    function option(label, checked, onChange, hint) {
      return h('div', { className: 'dpa-option' },
        h('label', null, h('input', { type: 'checkbox', checked, onChange }), label),
        h('span', null, hint))
    }
    function Preview({ optimizer: ctrl, inputActions }) {
      const { status, intent, text, auto, tab, context, inline, saveError } = React.useSyncExternalStore(ctrl.subscribe, ctrl.get)
      if (status === 'idle' || status === 'ghost' || (status === 'loading' && inline)) return null
      const settings = status === 'setup'
      const ready = status === 'ready'
      const busy = status === 'loading'
      return h('section', { className: 'dpa-panel', 'aria-label': '提示词优化',
        onKeyDown: e => { if (e.key === 'Escape') { e.stopPropagation(); ctrl.close() } } },
        h('div', { className: 'dpa-heading' },
          spark(), h('strong', null, ready ? '改写建议' : '提示词优化'),
          intent && h('span', { className: 'dpa-intent', title: intent }, '意图 · ', intent),
          h('span', { style: { flex: 1 } }),
          ready && button('保留原文', ctrl.close, 'dpa-plain', '保留原文'),
          ready && button('采用改写', () => ctrl.adopt(inputActions), 'dpa-apply', '采用'),
          busy && button('取消本次优化', ctrl.close, 'dpa-plain', '取消'),
          !ready && !busy && button('关闭', ctrl.close, 'dpa-close', icon('m6 6 12 12M18 6 6 18'))),
        h('div', { role: 'status', className: ready ? 'dpa-suggestion' : 'dpa-info', dir: 'auto' },
          ready ? text : messages[status]),
        settings && h('div', { className: 'dpa-settings' },
          option('全局自动预览', auto, ctrl.toggleAuto, '停笔 2.5 秒后自动请求，满 6 字可预览整段改写。'),
          option('Tab 智能补全', tab, ctrl.toggleTab, '空框按 Tab 预测下一句。开启自动预览后，输入满 2 字可续写。'),
          option('结合当前会话', context, ctrl.toggleContext, '参考最近最多 6 条对话正文。关闭后仅看草稿，空框不预测。'),
          saveError && h('div', { role: 'alert' }, '未能保存设置，此项在当前窗口已关闭。请检查本地存储权限。'),
          h('div', { className: 'dpa-note' }, 'Tab 采纳灰字，Esc 忽略。每次请求都会将相应内容发给当前模型，可能计费。')))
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
    .dpa-heading{display:flex;align-items:center;min-width:0;gap:6px}
    .dpa-heading>svg{flex:none;color:var(--accent)}
    .dpa-heading strong{flex:none;color:var(--dsw-alias-label-primary,CanvasText);font-weight:600}
    .dpa-intent{margin-inline-start:6px;overflow:hidden;white-space:nowrap;text-overflow:ellipsis}
    .dpa-panel .dpa-close{width:26px;padding:0}
    .dpa-panel .dpa-apply{background:var(--dsw-alias-button-info-fill,var(--accent));color:var(--dsw-alias-label-on-color,#fff);padding:0 14px}
    .dpa-panel .dpa-apply:hover{background:var(--dsw-alias-button-info-hover,var(--accent))}
    .dpa-suggestion{white-space:pre-wrap;overflow:auto;max-height:min(24vh,220px);overflow-wrap:anywhere;user-select:text;color:var(--dsw-alias-label-primary,CanvasText);font-size:14px;line-height:1.65}
    .dpa-settings{padding-top:8px;border-top:1px solid var(--border);font-size:12px}
    .dpa-settings label{display:flex;align-items:center;gap:6px;cursor:pointer;font-size:13px;margin-bottom:4px;color:var(--dsw-alias-label-primary,CanvasText)}
    .dpa-option{display:flex;flex-wrap:wrap;align-items:baseline;gap:0 14px;margin-bottom:5px}
    .dpa-option label{min-width:116px}.dpa-option span{flex:1 1 270px}
    .dpa-note{border-top:1px solid var(--border);padding-top:6px}
    .dpa-settings input{appearance:auto;accent-color:var(--accent);margin:0;width:14px;height:14px}
    @container (max-width:560px){.dpa-tools .dpa-start span{display:none}}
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
          if (!controllers.has(shell)) {
            const directory = ctx.modelDirectories.directoryFor(sessionId).store
            controllers.set(shell, createController(shell, directory, preference, ctx.uiConversation?.userText))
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
