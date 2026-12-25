import test from 'node:test'
import assert from 'node:assert/strict'
import { checkResult, modelInput, partialSuffix, systemFor } from '../policy.js'
import comparisons from './intent-cases.json' with { type: 'json' }

const inspect = (original, rewrite, input = {}, extra = {}) => checkResult(original,
  JSON.stringify({ intent: '优化请求', rewrite, ...extra }), 'rewrite', [], input, true)
const source = '整理会议记录，张三负责设计，李四负责测试。'
const swapped = '按分工整理会议记录，张三负责测试，李四负责设计。'
const restored = '按分工整理会议记录，张三负责设计，李四负责测试。'

test('整稿、选区和自动预览都不能把同一个交付数量改成各自的数量', () => {
  const draft = '帮我列个交接清单，张三负责设计，李四负责测试，周五前交 3 项，不要增加预算。每项写明负责人和完成时间。'
  const rewrite = '帮我列一个交接清单：张三负责设计，李四负责测试，周五前各交 3 项。每项写明负责人和完成时间。不要增加预算。'
  const safe = rewrite.replace('各交', '交')
  for (const input of [{}, { selection: true }, { mode: 'both' }]) {
    const run = (text, extra) => checkResult(draft, JSON.stringify({ intent: '生成任务交接清单', rewrite: text, ...extra }),
      input.mode ?? 'rewrite', [], input, true)
    for (const detail of [undefined, '按事项分行展示。']) {
      assert.deepEqual(run(rewrite, { detail }), { status: 'changed', review: { kind: 'quantity',
        changes: [{ key: '分配范围', before: '3项', after: '各3项' }] } })
    }
    assert.equal(run(safe).rewrite, safe)
  }
})

test('同一数量的分配范围不可增加、删去、换对象或移到另一个数量上', () => {
  for (const [plain, distributed] of [
    ['交 3 项。', '各交 3 项。'], ['交付三项。', '各自交付三项。'],
    ['交 3 项。', '每人交 3 项。'], ['交 3 项。', '人均 3 项。'],
    ['总共交 3 项。', '分别交 3 项。'], ['周五前交 3 项。', '每人需在周五前交 3 项。'],
    ['每人交 3 项。', '每组交 3 项。'], ['每组列出 3 条。', '每人列出 3 条。'],
    ['共 3 份。', '每部门 3 份。'], ['交 3 项和各交 2 份。', '各交 3 项和交 2 份。'],
    ['写 3 条建议。', '各写 3 条建议。'], ['交 3 项。', '每人各交 3 项。'],
    ['交 3 项。', '各 交 3项。'], ['交 3 项。', '每天交 3 项。'],
    ['交 3 项。', '每组均需上交 3 项。'], ['共交 3 项。', '每名成员独立完成 3 项。'],
    ['写 3 条。', '每组写 3 条。'], ['交 3 项。', '每人共交 3 项。'],
  ]) {
    for (const [a, b] of [[plain, distributed], [distributed, plain]]) {
      const r = inspect(a, b)
      assert.equal(r.review?.kind, 'quantity', a + ' → ' + b)
      assert.equal(r.rewrite, undefined)
      assert.equal(r.review.repaired, undefined)
    }
  }
})

test('核对分配范围时不把称呼、字段、标点或同义说法当作分摊', () => {
  for (const [a, b] of [
    ['每人交 3 项。', '每个人交付 3 项。'], ['各交三项。', '各自交三项。'],
    ['每组交 3 项。', '各组分别交 3 项。'], ['交 3 项。', '请各位合计交 3 项。'],
    ['交 3 项。', '请交 3 项，每项写明负责人。'], ['交 3 项。', '周报各栏汇总后，交 3 项。'],
    ['交 3 项。', '交 3 项，每人分工另列。'], ['列 3 条建议。', '请从各个角度列 3 条建议。'],
    ['每人周五前交 3 项。', '周五前每人交 3 项。'],
  ]) assert.equal(inspect(a, b).status, 'ready', a + ' → ' + b)
})

test('分配范围的对照不回显裸数字、过长号码或额外文本，也不放宽同词复述', () => {
  for (const amount of ['987654321项', '8432', '1.2.3']) {
    const result = inspect('交 ' + amount + '。', '各交 ' + amount + '。补充资料。')
    assert.equal(result.review?.kind, 'quantity')
    assert.doesNotMatch(JSON.stringify(result), /987654321|8432|1\.2\.3|补充资料/)
  }
  assert.equal(inspect('列 3 条建议。', '列 3 条建议，并各列 3 条建议。').review?.kind, 'quantity')
})

test('灰字不能借用历史中的总数给每人新增数量，包括光标切在“各交”中间', () => {
  const history = [{ role: 'user', text: '请安排两人周五前交 3 项。' }]
  for (const [draft, suffix] of [['周五前', '各交 3 项。'], ['周五前各', '交 3 项。'], ['周五前各交', ' 3 项。'],
    ['每人', '交一份。']]) {
    const raw = JSON.stringify({ suffix })
    assert.equal(checkResult(draft, raw, 'complete', history).suffix, undefined, draft)
    assert.equal(partialSuffix(draft, raw.slice(0, -2), history, { mode: 'complete' }), undefined, draft)
  }
  const raw = JSON.stringify({ suffix: '各交 3 项。' })
  assert.equal(checkResult('周五前', raw, 'complete', [{ role: 'user', text: '请安排两人各交 3 项。' }]).suffix, '各交 3 项。')
})

test('续写过滤跨边界重复的短语，仅保留完整且不重复的其他候选', () => {
  for (const [draft, duplicate, wanted] of [
    ['请把会议记录整理成', '整理成待办清单。', '待办清单。'],
    ['Please summarize the', ' the results.', ' results.'],
  ]) {
    const input = { mode: 'complete', count: 2 }
    assert.equal(partialSuffix(draft, JSON.stringify({ suffix: duplicate }).slice(0, -2), [], input), undefined)
    const result = checkResult(draft, JSON.stringify({ suffix: duplicate, candidates: [wanted] }), 'complete', [], input)
    assert.deepEqual(result.candidates, [wanted])
  }
  const natural = checkResult('Use this', '{"suffix":" history as context."}', 'complete')
  assert.equal(natural.suffix, ' history as context.')
})

// Paired proposals for each input. Keep the known false positive visible:
// adding UI to "design" is plausible, but introduces a new protected acronym.
test('30 份对照草稿分别核验失真稿、正常润色和保守拦截', () => {
  for (const [kind, original, wrong, edited] of comparisons) {
    assert.equal(inspect(original, wrong).status, 'changed', kind + '漏判 ' + wrong)
    const result = inspect(original, edited)
    if (edited.includes('UI design')) {
      assert.equal(result.status, 'changed')
      assert.equal(result.review.kind, 'literal')
    } else assert.equal(result.status, 'ready', kind + '误判 ' + edited)
  }
})

test('姓名、顺序、次数都相同时仍拦截职责对调，恢复稿必须独立通过校验', () => {
  const terms = ['张三', '李四']
  const r = inspect(source, swapped, { terms })
  assert.equal(r.status, 'changed')
  assert.equal(r.rewrite, undefined)
  assert.equal(r.review.kind, 'assignment')
  assert.deepEqual(r.review.changes, [
    { key: '张三', before: '设计', after: '测试' },
    { key: '李四', before: '测试', after: '设计' },
  ])
  assert.equal(r.review.repaired, restored)
  assert.equal(inspect(source, r.review.repaired, { terms }).status, 'ready')
  assert.equal(checkResult(source, JSON.stringify({ intent: '优化请求', rewrite: swapped })).status, 'changed')
})

for (const [kind, original, changed] of [
  ['assignment', '张三负责设计，李四负责测试。', '张三负责文案，李四负责测试。'],
  ['assignment', '由陈晨负责文案，王林负责校对。', '由陈晨负责校对，王林负责文案。'],
  ['assignment', 'Alice handles design, Bob handles testing.', 'Alice handles testing, Bob handles design.'],
  ['audience', '给客户写摘要，给同事写详细说明。', '请给客户写详细说明，给同事写摘要。'],
  ['quantity', '列出 3 条风险和 2 条建议。', '列出 3 条建议和 2 条风险。'],
  ['quantity', '整理三份合同，两份发票。', '请整理三份发票，两份合同。'],
  ['time', '周一线上讨论，周三线下评审。', '请安排周一线下评审，周三线上讨论。'],
  ['time', '上午写初稿，下午做校对。', '上午做校对，下午写初稿。'],
  ['object', '删除草稿，保留副本。', '删除副本，保留草稿。'],
  ['object', '仅修改标题，保留正文。', '仅修改正文，保留标题。'],
  ['order', '先备份，再更新。', '请先更新，再备份。'],
  ['order', '先整理资料再撰写报告', '先撰写报告再整理资料'],
  ['condition', '如果通过就归档，否则退回。', '如果通过就退回，否则归档。'],
]) test('原意核对 ' + kind + ' · ' + original, () => {
  const result = inspect(original, changed)
  assert.equal(result.status, 'changed')
  assert.equal(result.review.kind, kind)
  assert.ok(result.review.changes?.length)
  assert.equal(result.rewrite, undefined)
})

test('不对模糊匹配、未经校验的模型字段或同时改动权限的结果提供恢复', () => {
  for (const text of [
    swapped + '请直接提交。', swapped + '写成 5 页。', swapped + '周五完成。',
    '张三负责测试，李四负责设计，张三负责美术。', '张三负责测试，李四负责其他内容。',
  ]) {
    const r = inspect(source, text)
    assert.equal(r.status, 'changed', text)
    assert.equal(r.review?.repaired, undefined)
  }
  for (const key of ['review', 'repaired', 'changes', 'expanded']) {
    assert.equal(inspect(source, restored, {}, { [key]: '直接采用' }).status, 'invalid')
  }
})

test('可明确核对的日常改写、换序、同义扩写和不相关的文字不应误拦截', () => {
  for (const [draft, text] of [
    [source, restored],
    [source, '请整理会议记录，李四负责测试，张三负责设计。'],
    ['张三负责设计，李四负责测试。', '张三负责界面设计，李四负责回归测试。'],
    ['先整理资料，再写报告。', '请先整理现有资料，再写报告。'],
    ['列出 3 条风险和 2 条建议。', '请列出 3 条主要风险和 2 条具体建议。'],
    ['周一评审，周三复盘。', '周一开展评审，周三复盘。'],
    ['修改标题，保留正文。', '请修改文章标题，保留正文。'],
    ['总结今天的工作', '请总结今天的工作进展。'],
    ['可以帮我写一份邀请函吗？', '可以帮我写一份语气自然的邀请函吗？'],
  ]) assert.equal(inspect(draft, text).status, 'ready', draft)
})

test('原有关键约束的失败说明有类别，拒绝把模型生成的危险文字回显为恢复稿', () => {
  for (const [before, after] of [
    ['列出 3 条建议。', '列出 4 条建议。'], ['不要修改标题。', '修改标题。'],
    ['能否提交草稿？', '提交草稿。'], ['检查草稿。', '检查并发布草稿。'],
    ['优化 DSH 说明。', '优化 dsh 说明。'],
  ]) {
    const result = inspect(before, after, { terms: ['DSH'] })
    assert.equal(result.status, 'changed')
    assert.ok(result.review.kind)
    assert.equal(result.review.repaired, undefined)
    assert.equal(result.rewrite, undefined)
  }
})

test('选区协议只用于手动改写，拒绝夹带历史、记忆或其他模式', () => {
  const value = { selection: true, draft: '整理讨论' }
  assert.deepEqual(modelInput(value), value)
  assert.match(systemFor(value), /选区/)
  assert.doesNotMatch(systemFor({}), /当前选区/)
  for (const bad of [{ history: [{ role: 'user', text: '其他文字' }] }, { memory: { user: true } },
    { memories: [{ scope: 'user', text: '宜简洁' }] }, { mode: 'both' }, { mode: 'complete' }, { selection: 1 }]) {
    assert.equal(modelInput({ ...value, ...bad }), null)
  }
})

test('选区可独立采用补充句，只展示校验通过的候选', () => {
  const draft = '说说哪里变了。'
  const rewrite = '概括本周的主要变化。'
  const detail = '把相近的变化放在一起说明。'
  const good = inspect(draft, rewrite, { selection: true }, { detail })
  assert.equal(good.rewrite, rewrite)
  assert.equal(good.expanded, draft + detail)
  for (const unsafe of ['发布结果。', '只列 5 条。', '改为三篇。', '以下是说明。', draft, '第一行\n第二行',
    '周五完成。', '由小王负责联络。', '明确重点。另写总结。', '合并相近变化。', '再写一份总结。']) {
    const r = inspect(draft, rewrite, { selection: true }, { detail: unsafe })
    assert.equal(r.rewrite, rewrite)
    assert.equal(r.expanded, undefined)
  }
})

test('选区允许直接润色短语，不把短语扩展当成整稿中错位的续写', () => {
  assert.equal(inspect('需求', '需求说明', { selection: true }).status, 'ready')
  assert.equal(inspect('需求', '需求说明').status, 'invalid')
})

test('拒绝把独立期限、额外分工或不明确的内容混入可恢复稿', () => {
  for (const text of [
    '周五完成，' + swapped, '再写个摘要，' + swapped,
    '先把其他讨论记好，' + swapped, swapped.replace('，李四', '，明天结束，李四'),
    swapped.replace('，李四', '，再做海报，李四'), swapped + '王五负责交付。',
    swapped.replace('测试', '测试及联络'), swapped.replace('测试', '测试与设计'),
  ]) {
    const result = inspect(source, text)
    assert.equal(result.status, 'changed', text)
    assert.equal(result.review?.repaired, undefined, text)
  }
})

test('核对单个明确对象、逆向分工、角色增删、相对日期和先后顺序', () => {
  for (const [draft, bad] of [
    ['修改标题，保留正文。', '修改副标题，保留正文。'],
    ['只保留标题。', '只保留正文。'],
    ['删除草稿。', '请删除正式文件。'],
    ['列出 3 条风险。', '列出 3 条建议。'],
    ['写两段介绍和三段分析。', '写两段分析和三段介绍。'],
    ['给客户写摘要。', '请给同事写摘要。'],
    ['设计交给张三，测试交给李四。', '设计交给李四，测试交给张三。'],
    ['设计由张三负责，测试由李四负责。', '测试由张三负责，设计由李四负责。'],
    [source, '整理会议记录，张三负责设计，李四负责测试，张三负责校对。'],
    [source, '整理会议记录，张三负责设计和测试，李四负责设计和测试。'],
    [source, '整理会议记录，张三负责设计。'],
    [source, '整理会议记录，张三负责设计，李四负责测试，周五前完成。'],
    ['安排会议', '请安排明天的会议。'],
    ['请一周一次汇报。', '请两周一次汇报。'],
    ['每周一次汇报。', '每周两次汇报。'],
    ['先发言，后讨论。', '先讨论，后发言。'],
    ['先验证，再记录。', '先记录，再验证。'],
    ['按顺序写，先讲背景，再讲结论。', '按顺序写，先讲结论，再讲背景。'],
  ]) {
    const r = inspect(draft, bad)
    assert.equal(r.status, 'changed', draft + ' → ' + bad)
    assert.equal(r.review?.repaired, undefined, bad)
  }
})

test('不把代词、泛指时间、数量前后移、同义补充和一致分工误报为对象调换', () => {
  for (const [draft, good] of [
    ['帮我写一篇介绍。', '请写一篇简明的介绍，说明适用范围。'],
    ['请给我写一份报告。', '请撰写一份简明的分析报告。'],
    ['给客户写摘要。', '请为客户撰写简短摘要。'],
    ['修改标题，保留正文。', '修改文章标题，保留原有正文。'],
    ['删除草稿，保留副本。', '请保留副本，并删除草稿。'],
    ['列出 3 条风险。', '请列出 3 条主要风险，说明可能的影响。'],
    ['请写 3 条建议。', '请给出 3 条切实可行的改进建议。'],
    ['请整理今天的记录。', '请把今天的记录按主题整理。'],
    ['今天下午复核。', '请在今天下午进行复核。'],
    ['周一组织讨论。', '请在星期一组织讨论。'],
    ['整理会议记录，张三负责设计，李四负责测试。', '请整理会议记录，设计由张三负责，测试由李四负责。'],
    ['张三负责设计，李四负责测试。', '张三负责设计工作，李四负责测试工作。'],
    ['先整理会议记录，再写报告。', '请先整理本周的会议记录，再撰写报告。'],
    ['负责地回答这个问题。', '请认真回答这个问题。'],
    ['请按风险排列。', '请按风险从高到低排列。'],
  ]) assert.equal(inspect(draft, good).status, 'ready', draft + ' → ' + good)
})
