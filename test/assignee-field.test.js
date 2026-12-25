import test from 'node:test'
import assert from 'node:assert/strict'
import { checkResult, systemFor } from '../policy.js'
import { relationChange } from '../relations.js'

const check = (draft, rewrite, input = {}, detail) => checkResult(draft,
  JSON.stringify({ intent: '梳理分工', rewrite, detail }), 'rewrite', [], input, true)

test('交接说明里的负责人是字段名，不是新分工', () => {
  const original = '麻烦把分工写明白点，张三负责设计，李四负责测试，周五前整理成 3 条交接要点。'
  for (const detail of [
    '再写明负责人和完成时间。', '逐项列出负责人与交付时间。', '注明负责人、状态和截止时间。',
    '列明任务负责人及进度。', '请标出负责人的姓名。', '写出负责人。', '补充负责人姓名。',
    '每条先点明负责人和职责，再写清要交接的具体内容。', '按人列出各自负责的事项。',
    '每条写清楚负责人、要办什么事、什么时候交。',
    '表中写明每项由谁负责、什么时候做完。', '每条先写姓名，再写其负责的事项。'
  ]) {
    const result = check(original, original + detail)
    assert.equal(result.status, 'ready', detail + JSON.stringify(result.review))
    assert.equal(check(original + detail, original + '另外，' + detail).status, 'ready', detail)
  }
})

test('选区补充字段时保留独立选项，具体分工仍校验', () => {
  const draft = '说清交接事项。'
  const rewrite = '写清交接事项。'
  const detail = '再写明负责人和完成时间。'
  assert.equal(check(draft, rewrite, { selection: true }, detail).expanded, draft + detail)
  assert.equal(check(draft, rewrite, { selection: true }, '小李负责测试。').expanded, undefined)
  assert.deepEqual(relationChange(draft, draft + detail + '小李负责测试。')?.changes,
    [{ key: '小李', before: '', after: '测试' }])
})

test('负责人事等动宾短语不能按字段名过滤，漏人、换人、加人仍拦截', () => {
  for (const task of [
    '人事招聘', '人员培训', '人工智能', '人口统计', '人才引进', '人力资源',
    '人机交互', '人脸绘画', '人和车辆登记', '人与设备的登记', '人及车辆登记',
  ]) {
    const a = '张三负责' + task + '，李四负责测试。'
    for (const b of [
      '请张三负责测试，李四负责' + task + '。',
      '王五负责' + task + '，李四负责测试。',
      '李四负责测试。', a + '王五负责' + task + '。'
    ]) assert.equal(relationChange(a, b)?.kind, 'assignment', a + ' → ' + b)
  }
  assert.equal(relationChange('张三负责设计。', '张三负责设计，项目负责人为小林。')?.kind, 'assignment')
})

test('英文句号后的姓名应当参与分工比对，不能漏掉句首第一人', () => {
  const source = 'Write a handoff. Nora handles design. Leo handles testing.'
  assert.equal(check(source, 'Write a handoff: Nora handles design, Leo handles testing.').status, 'ready')
  assert.equal(check(source, 'Write a handoff. State that Nora handles design and Leo handles testing.').status, 'ready')
  for (const bad of [
    'Write a handoff. Nora handles testing. Leo handles design.',
    'Write a handoff. Nora handles billing. Leo handles testing.',
    'Write a handoff. State that Nora handles testing and Leo handles design.',
    'Write a handoff. Leo handles testing.',
  ]) assert.equal(check(source, bad).review?.kind, 'assignment', bad)
})

test('人员字段填有具体姓名时区分换人和换标点，不自动调换人名', () => {
  for (const field of ['负责人', '项目负责人', '测试负责人']) {
    const original = field + '是小林。'
    assert.equal(check(original, field + '：小林。').status, 'ready', field)
    assert.equal(check(original, field + '为小林。').status, 'ready', field)
    for (const target of ['小王', '小林子', '王林']) {
      const result = check(original, field + '：' + target + '。')
      assert.equal(result.review?.kind, 'assignment', field + target)
      assert.equal(result.review?.repaired, undefined)
    }
  }
  for (const generic of ['逐项写明由谁负责。', '负责人待定。', '负责人：待确认。']) {
    assert.equal(relationChange('整理交接清单。', '整理交接清单，' + generic), undefined)
  }
  assert.equal(check('整理交接清单。', '整理交接清单，负责人：小赵。').review?.kind, 'assignment')
  assert.deepEqual(relationChange('整理任务。', '整理任务，项目负责人是小林。')?.changes,
    [{ key: '小林', before: '', after: '项目负责人' }])
})

test('改写保持请求口吻，自动改写共享规则，纯灰字及选区沿用原协议', () => {
  for (const input of [{}, { mode: 'both' }]) {
    const prompt = systemFor(input)
    assert.match(prompt, /用户给助手的请求/)
    assert.match(prompt, /整段否定分句/)
    assert.match(prompt, /原话是问题就保留问句/)
  }
  for (const input of [{ selection: true }, { mode: 'next' }, { mode: 'complete' }]) {
    assert.doesNotMatch(systemFor(input), /通知正文/)
  }
})

test('分工前的「其中」和按负责人分组不会创建新人，实际换人仍提示', () => {
  const draft = '张三负责设计，李四负责测试。'
  for (const same of [
    '其中张三负责设计，李四负责测试。',
    '其中由张三负责设计，李四负责测试。',
    '请按负责人分组排列，张三负责设计，李四负责测试。',
    '张三负责设计，李四负责测试。按负责人排序。',
  ]) assert.equal(check(draft, same).status, 'ready', same)
  for (const bad of [
    '其中王五负责设计，李四负责测试。',
    '其中张三负责测试，李四负责设计。',
    '其中张三负责设计，李四负责测试。小林负责人事招聘。',
    '其中张三负责设计，李四负责测试。小何负责人员分组。',
  ]) assert.equal(check(draft, bad).review?.kind, 'assignment', bad)
  assert.equal(check(draft, '其中张三负责测试，李四负责设计。').review.repaired,
    '其中张三负责设计，李四负责测试。')
  assert.equal(check(draft, '其中张三负责测试，李四负责设计。另请开会。').review.repaired, undefined)
})

test('列举分工时分开引导词和姓名，正反向比较都保留完整人名', () => {
  const draft = '帮我列个交接清单，张三负责设计，李四负责测试，周五前交 3 项，不要增加预算。每项写明负责人和完成时间。'
  for (const lead of ['包含', '包括', '涵盖', '请明确', '并写明', '其中需包含由', '请列出 ', '同时注明']) {
    const listed = draft.replace('张三', lead + '张三')
    for (const selection of [false, true]) {
      const target = listed.replace('列个', '列一份')
      assert.equal(check(draft, target, { selection }).status, 'ready', target)
      assert.equal(check(listed, draft, { selection }).status, 'ready', listed)
      const other = check(draft, target.replace('张三', '王五'), { selection })
      assert.deepEqual(other.review?.changes, [{ key: '王五', before: '', after: '设计' }])
      const swap = check(draft, target.replace('设计', '测试').replace('李四负责测试', '李四负责设计'), { selection })
      assert.deepEqual(swap.review?.changes?.map(x => x.key), ['张三', '李四'])
      assert.equal(swap.review.repaired, undefined)
    }
  }
})

test('仅移除明确的列举引导词，不按姓名后缀合并人员或忽略额外分工', () => {
  const draft = '张三负责设计，李四负责测试。'
  for (const prefix of ['不包含', '除了', '原来由', '项目组', '包含小', '包含王五和']) {
    assert.equal(check(draft, prefix + draft).status, 'changed', prefix)
  }
  for (const name of ['包含', '包小林', '欧阳明', 'Nora', '前端团队']) {
    const source = draft.replace('张三', name)
    assert.equal(check(source, '包含' + source).status, 'ready', name)
    assert.equal(check(draft, '包含' + draft + '其中' + name + '负责人事招聘。').review?.kind, 'assignment', name)
  }
  assert.equal(check(draft, '包含' + draft + '周五交付。').review?.kind, 'time')
  assert.equal(check(draft, '包含' + draft + '再列 2 项。').review?.kind, 'quantity')
})

test('交接清单的口语量词可补齐，逐项数量、分工、时间和限制不放宽', () => {
  const draft = '帮我列个交接清单，张三负责设计，李四负责测试，周五前交 3 项，不要增加预算。每项写明负责人和完成时间。'
  const target = '帮我列一份交接清单，周五前交 3 项。张三负责设计，李四负责测试。每项写明负责人和完成时间。不要增加预算。'
  for (const selection of [false, true]) {
    assert.equal(check(draft, target, { selection }).rewrite, target)
    assert.equal(check(draft, target.replace('张三', '其中张三'), { selection }).status, 'ready')
    for (const [from, to, kind] of [
      ['一份', '两份', 'quantity'], ['3 项', '4 项', 'quantity'], ['3 项', '三份', 'quantity'],
      ['3 项', '货', 'quantity'], ['周五', '周四', 'time'], ['张三', '王五', 'assignment'],
      ['不要增加', '增加', 'limit'], ['交接清单', '交接报告', 'quantity'],
    ]) assert.equal(check(draft, target.replace(from, to), { selection }).review?.kind, kind, to)
  }
})

test('只有开头隐含的单份交付物可补一，不能新增、删除、分摊或追加数量', () => {
  for (const [source, same] of [
    ['请写份周报。', '请写一份周报。'], ['帮我做个计划，分 3 步。', '请做一个计划，分 3 步。'],
    ['列个清单。', '请列出一份清单。'],
  ]) assert.equal(check(source, same).status, 'ready', same)
  for (const [source, bad] of [
    ['请写周报。', '请写一份周报。'], ['写一份周报。', '写份周报。'],
    ['帮我列个清单。', '帮我列一个清单，再写一份报告。'],
    ['帮我列个清单。', '各列一份清单。'], ['请写份周报。', '每人写一份周报。'],
    ['做个计划。', '做一份计划和一份预算。'], ['整理 3 份材料。', '整理一份材料。'],
  ]) assert.equal(check(source, bad).review?.kind, 'quantity', bad)
})

test('同个清单后改用冒号、括号或空格不应提示数量变化', () => {
  const draft = '帮我列个交接清单，张三负责设计，李四负责测试，周五前交 3 项，不要增加预算。'
  for (const sep of ['：', ': ', '  ，', ' ：\n', '\r\n', '（共 3 项）：', '(共 3 项): ']) {
    let target = draft.replace('列个交接清单，', '列一份交接清单' + sep)
    if (sep.includes('3 项')) target = target.replace('交 3 项', '交付')
    for (const selection of [false, true]) {
      assert.equal(check(draft, target, { selection }).status, 'ready', target)
      for (const [a, b, kind] of [
        ['一份', '两份', 'quantity'], ['3 项', '5 项', 'quantity'], ['清单', '计划', 'quantity'],
        ['张三', '小刘', 'assignment'], ['周五', '周六', 'time'], ['不要', '', 'limit'],
      ]) assert.equal(check(draft, target.replace(a, b), { selection }).review?.kind, kind, target + b)
    }
  }
})

test('核对数量只展示简短的数量词，不回显整段改写、长号码或未标明单位的数值', () => {
  const draft = '帮我列个交接清单，周五前交 3 项。'
  for (const [text, after] of [
    ['请列一份交接清单：周五前交 4 项。', '4项'],
    ['请列个交接清单，周五前交付。', ''],
    ['请列个交接清单，周五前交 3 项，另写两份报告。', '3项、两份'],
    ['请列个交接清单，周五前交 3 份。', '3份'],
  ]) {
    const r = check(draft, text)
    assert.equal(r.status, 'changed')
    assert.deepEqual(r.review, { kind: 'quantity', counts: { before: '3项', after } })
    assert.equal(r.rewrite, undefined)
    assert.equal(r.review.repaired, undefined)
    assert.deepEqual(checkResult(draft, JSON.stringify({ intent: '核对', rewrite: text })), { status: 'changed' })
  }
  for (const replacement of ['23456789项', '8432', '1.2.3', '3项、4项、5项、6项、7项、8项、9项']) {
    const r = check(draft, draft.replace('3 项', replacement))
    assert.equal(r.status, 'changed', replacement)
    assert.equal(r.review.counts, undefined)
    assert.equal(JSON.stringify(r).includes(replacement), false)
  }
})
