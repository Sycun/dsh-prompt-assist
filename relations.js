// Compare only relationships that have explicit anchors in the text. This
// runs on the host after validating the model's output, without a second call.
// Only consume explicit introductory words at a clause boundary. Matching a
// known name by suffix would also turn "项目组张三" or "小张三" into "张三".
const assignment = new RegExp(
  /(?:^|[，,、。；;！!？?\n：:•-]|\.(?=[ \t])|\b(?:and|that)\s+|以及|和|并由)[ \t]*/.source +
  /(?:(?:其中|请|安排|由|让|交给|指派)[ \t]*){0,4}/.source +
  /(?:(?:并|同时|还|具体|分别)?(?:需要?|应当?|要)?(?:包含|包括|涵盖|列出|列明|写明|注明|标明|明确|说明)[ \t]*(?:由|让|安排|交给|指派)?[ \t]*)?/.source +
  /([\p{Script=Han}]{1,8}|[A-Za-z][\w-]{0,30})[ \t]*(?:负责|承担|主导|handles?\b|is responsible for\b|owns\b)/u.source, 'dgiu')
const markers = {
  assignment,
  audience: /(?:写给|面向|给|向|为)([\p{Script=Han}]{1,10}?)(?:撰写|写|提供|说明|介绍|展示|准备|整理|生成|发送|解释|做)/dgu,
  quantity: /((?:\d+(?:\.\d+)?|[零〇一二三四五六七八九十百千万两]{1,16})[ \t]*(?:条|项|个|份|篇|段|组|类|张|页|行|本|封|种|次|人|件|台|套|章|节))/dgu,
  time: /((?:(?:本|下|上)?(?:周|星期|礼拜)[一二三四五六日天]|今天|明天|后天|昨天|(?:\d{1,2}月)?\d{1,2}[日号])(?:上午|下午|中午|晚上|早上)?|上午|下午|中午|晚上|早上|\d{1,2}[:：]\d{2}|\b(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday)\b)/dgiu,
  object: /(保留|删除|移除|清空|覆盖|修改|改动|更新|提交|发布|发送|安装|卸载|备份|恢复|替换|跳过|\b(?:keep|delete|remove|update|replace|preserve)\b)/dgiu,
  order: /(首先|先|然后|接着|再|最后|(?<=[，,；;])后|\b(?:first|then|finally)\b)/dgiu,
  condition: /(否则|那么|则|就|\b(?:then|else)\b)/dgiu,
}
// A labelled owner is explicit but cannot be repaired as a duty permutation.
const namedOwner = /(?:^|[，,、。；;！!？?\n：:•-])[ \t]*([\p{Script=Han}]{0,6}负责人)[ \t]*(?:是(?!否)|为|[：:])[ \t]*([\p{Script=Han}]{1,6}|[A-Za-z][\w-]{0,30})(?=[ \t]*(?:[，,。；;！!？?\n.]|$))/gu
const reverseDuty = /(?:^|[，,、。；;！!？?\n：:•-])\s*(?:请|把|将)*([\p{Script=Han}\w-]{1,20}?)(?:交给|交由|由)([\p{Script=Han}\w-]{1,10}?)(负责|承担|主导)?(?=[，,。；;！!？?\n]|$)/dgu
const clause = /^[ \t:：]*([^，,。；;！!？?\n.]{1,64})/du
const clean = text => text.replace(/[\p{P}\s]/gu, '').toLowerCase()
function anchor(kind, value) {
  const key = value.replace(/[ \t]/g, '')
  if (kind === 'time') return key.replace(/星期|礼拜/u, '周').replace(/周天/u, '周日')
  if (kind === 'order') return /^(?:首先|先|first)$/iu.test(key) ? '先'
    : /^(?:最后|finally)$/iu.test(key) ? '最后' : '再'
  if (kind === 'condition') return /^(?:否则|else)$/iu.test(key) ? '否则' : '则'
  return key
}

const unspecifiedOwner = /^(?:谁|谁来|何人|哪位|哪一位|哪个人|待定|待确认|未指定)$/u

// “负责人” is frequently a column label. Only ignore unambiguous field
// endings. “负责人事招聘” and “负责人员培训” are still real assignments.
function describesRole(subject, tail) {
  if (/^(?:按|按照|根据|依照)$/u.test(subject) && /^人(?:分组|分类|排序|排列|汇总)/u.test(tail)) return true
  if (/^人(?:$|姓名|联系方式|信息|名单|字段|一栏|的(?:姓名|联系方式))/u.test(tail)) return true
  // “负责人和时间” names two fields; “张三负责人和车辆登记” assigns a task.
  if (/^人[和与及或、]/u.test(tail) &&
      (/(?:[标注指写点列说]明|写清(?:楚)?|标注|列出|明确|包含|记录|填写|部门|项目|任务|的)$/u.test(subject) ||
        /^人.(?:截止|交付|完成|日期|时间|期限|状态|进度|职责|联系方式|分工|计划|任务|工作内容)/u.test(tail))) return true
  if (/(?:谁|谁来|何人|哪位)$/u.test(subject)) return true
  return /(?:其|各自|每人|各人|每个人|各方|各成员)$/u.test(subject) &&
    /^的(?:任务|事项|工作|内容|部分|范围|环节)/u.test(tail)
}

function pairs(text, kind) {
  const all = [...text.matchAll(markers[kind])]
  const rows = []
  const ownerFields = kind === 'assignment' ? new Set() : null
  if (ownerFields) {
    for (const m of text.matchAll(namedOwner)) {
      ownerFields.add(m.index)
      if (unspecifiedOwner.test(m[2])) continue
      rows.push({ key: m[2], value: m[1], norm: clean(m[1]), reverse: true })
    }
  }
  for (const [i, match] of all.entries()) {
    if (ownerFields?.has(match.index)) continue
    const start = match.indices[0][1]
    const span = text.slice(start, Math.min(start + 80, all[i + 1]?.index ?? text.length))
    const tail = clause.exec(span)
    if (!tail) continue
    const value = tail[1].trim().replace(/(?:[ \t]+and|以及|和|及|与|并|、)$/iu, '')
    if (!value || !/[\p{L}\p{N}]/u.test(value)) continue
    const key = anchor(kind, match[1])
    if (kind === 'assignment' && match[0].endsWith('负责') && describesRole(key, value)) continue
    const offset = start + tail.indices[1][0]
    if (kind === 'audience' && /^(?:我|你|他|她|我们|大家|自己)$/u.test(key)) continue
    rows.push({ key, value, norm: clean(value), start: offset, end: offset + value.length })
  }
  if (kind === 'assignment') {
    for (const m of text.matchAll(reverseDuty)) {
      if (unspecifiedOwner.test(m[2]) || (!m[3] && !/交给|交由/u.test(m[0]))) continue
      rows.push({ key: m[2], value: m[1], norm: clean(m[1]), reverse: true })
    }
  }
  return rows
}

function compatible(a, b) {
  if (a === b) return true
  // Allow a qualifier ("设计" → "界面设计") or insertion inside a phrase.
  const [short, long] = a.length <= b.length ? [a, b] : [b, a]
  if (short.length < 2) return false
  if (long.includes(short)) {
    const extra = long.replace(short, '')
    return !/^(?:主|副)$/u.test(extra) && !/(?:和|以及|及其|与|并且|或者)/u.test(extra)
  }
  return short.length >= 4 && long.startsWith(short.slice(0, 2)) && long.endsWith(short.slice(-2))
}

// Repair only an unambiguous permutation of short duties. Replace indexed
// spans, never global occurrences. The caller must revalidate the full text.
function restore(original, rewrite, before, after) {
  if (before.length < 2 || before.length > 8 || before.length !== after.length) return
  const roles = new Map(before.map(row => [row.key, row.value]))
  const duties = new Set(roles.values())
  if (before.some(row => row.reverse) || roles.size !== before.length || duties.size !== before.length ||
      new Set(after.map(row => row.key)).size !== after.length ||
      after.some(row => row.reverse || !roles.has(row.key) || !duties.delete(row.value) ||
        !/^[\p{L} ]{1,20}$/u.test(row.value))) return
  let result = rewrite
  for (const row of after.toReversed()) {
    result = result.slice(0, row.start) + roles.get(row.key) + result.slice(row.end)
  }
  // A new clause anywhere, even before the first duty, requires a retry.
  // Allow only politeness, formatting and an explicit division-of-work lead.
  const plain = text => text.normalize().replace(/(?:^|(?<=[，,。；;\n：:]))\s*(?:请)?(?:按(?:照)?分工)?(?:其中)?(?:由)?/gu, '')
    .replace(/[\s，,。；;：:、]/gu, '')
  if (plain(original) === plain(result)) return result
}

// Short, concrete noun phrases can be checked even if there is only one
// number/operation. Long descriptions, pronouns and reworded prose are noisy.
function distinctTarget(a, b, kind) {
  if (!b || !['quantity', 'object'].includes(kind)) return false
  if (!/^[\p{Script=Han}]{2,6}$/u.test(a) || !/^[\p{Script=Han}]{2,10}$/u.test(b)) return false
  if (/^(?:一个|一份|一些|这|那|原有|有关|所有)|的|并|把|按|从|为|成|来|以/u.test(a)) return false
  if (a.includes(b) || b.includes(a)) return true
  return !Array.from(a.matchAll(/(?=(..))/gu), m => m[1]).some(word => b.includes(word))
}

function compare(kind, original, rewrite) {
  const before = pairs(original, kind)
  if (!before.length && kind !== 'assignment' && kind !== 'time') return
  const after = pairs(rewrite, kind)
  const incoming = new Map(after.map(row => [row.key, row]))
  const keys = new Set(before.map(row => row.key))
  const changes = []
  if (kind === 'time') {
    const dates = text => new Set((text.match(markers.time) ?? []).map(date => anchor(kind, date)))
    const originalDates = dates(original), nextDates = dates(rewrite)
    for (const date of nextDates) {
      if (!originalDates.has(date)) return { kind, changes: [{ key: date, before: '', after: incoming.get(date)?.value || date }] }
    }
    for (const date of originalDates) {
      if (!nextDates.has(date)) return { kind, changes: [{ key: date, before: before.find(r => r.key === date)?.value || date, after: '' }] }
    }
  }
  if (kind === 'assignment') {
    for (const row of after) {
      if (!keys.has(row.key) || (after.length > before.length &&
          !before.some(r => r.key === row.key && compatible(r.norm, row.norm)))) {
        return { kind, changes: [{ key: row.key, before: '', after: row.value }] }
      }
    }
  }
  for (const row of before) {
    const found = incoming.get(row.key)
    if (found && compatible(row.norm, found.norm)) continue
    // With repeated anchors there isn't a unique mapping. Check all matches,
    // but don't claim that a particular one should be repaired.
    if (after.length !== incoming.size && after.some(r => r.key === row.key && compatible(r.norm, row.norm))) continue
    const moved = found && before.some(r => r.key !== row.key && compatible(r.norm, found.norm))
    const replaced = kind === 'audience' && !found && !rewrite.includes(row.key) &&
      after.some(r => compatible(r.norm, row.norm))
    const dropped = kind === 'object' && !found && /^(?:保留|keep|preserve)$/iu.test(row.key) &&
      !rewrite.includes(row.value) && !rewrite.includes(row.key)
    if (kind === 'assignment' || moved || replaced || dropped || distinctTarget(row.norm, found?.norm, kind)) {
      changes.push({ key: row.key, before: row.value, after: found?.value ?? '' })
    }
    if (changes.length === 8) break
  }
  if (!changes.length) return
  const result = { kind, changes }
  if (kind === 'assignment' && keys.size === before.length && changes.length >= 2) {
    const repaired = restore(original, rewrite, before, after)
    if (repaired) result.repaired = repaired
  }
  return result
}

export function relationChange(original, rewrite) {
  for (const kind of Object.keys(markers)) {
    const result = compare(kind, original, rewrite)
    if (result) return result
  }
}
