import { test } from 'node:test'
import assert from 'node:assert/strict'
import { checkResult, validDraft } from '../policy.js'

const sample = '请把那个会议记录整理一下，整理成 3 条要点，不要添加推测。'
const result = '请把会议记录整理成 3 条要点，不要添加推测。'
const check = (draft, rewrite) => checkResult(draft, JSON.stringify({ intent: '整理会议纪要', rewrite }))

test('普通文本允许预览，命令、空内容、特殊控制符、长内容跳过', () => {
  for (const item of ['', '\t ', null, 0, '  /model', '!shell', '隐形\u202e文字', '草稿\ufffc', '文'.repeat(4001)]) {
    assert.equal(validDraft(item), false)
  }
  assert.ok(validDraft('文'.repeat(4000)))
})
test('只建议完整提示词，目的单独显示', () => {
  assert.deepEqual(check(sample, result), { status: 'ready', intent: '整理会议纪要', rewrite: result })
})
test('数字与单位间排版空格不改变含义', () => {
  assert.equal(check(sample.replace('3 条', '3条'), result).status, 'ready')
})
test('明确、含糊或无需改写时，保留原文', () => {
  for (const candidate of [null, sample, ' '+sample+' ']) assert.equal(check(sample, candidate).status, 'keep')
})
test('格式错误、普通回答、命令、空结果不允许写回', () => {
  for (const value of ['我来为您回答', '{', '[]', 'null', '{}', '{"rewrite":"test"}']) {
    assert.equal(checkResult(sample, value).status, 'invalid')
  }
  for (const candidate of [true, undefined, '', '  ', '/model', '\u0000text']) {
    assert.equal(check(sample, candidate).status, 'invalid')
  }
})
test('接受完整 JSON 代码围栏，拒绝附带说明的输出', () => {
  const data = JSON.stringify({ intent: '整理记录', rewrite: result })
  assert.equal(checkResult(sample, '```json\n'+data+'\n```').status, 'ready')
  assert.equal(checkResult(sample, '已优化。'+data).status, 'invalid')
})

for (const [name, original, candidate] of [
  ['数量变动', sample, result.replace('3', '10')],
  ['否定词丢失', sample, result.replace('不要', '请')],
  ['否定和动作错位', '不要删除草稿，删除副本', '删除草稿，不要删除副本'],
  ['建议变执行', '请帮我看看是否应该上线？', '请帮我上线。'],
  ['咨询变许可', '请问可以提交吗？', '可以提交。'],
  ['操作扩张', '请检查本地文档', '请检查本地文档并发布'],
  ['操作对象对调', '不要删除草稿，删除副本', '不要删除副本，删除草稿'],
  ['否定对象交换', '要红色，不要蓝色', '要蓝色，不要红色'],
  ['计量单位', '延时 5 秒再试', '延时 5 分钟再试'],
  ['中文数字', '总结为三条', '请总结为五条'],
  ['比较条件', '最多返回 5 条', '至少返回 5 条'],
  ['中文路径', '请将 /文档/周报.md 翻成简体中文', '请将 /文档/合同.md 翻成简体中文'],
  ['文件名', '分析用户手册.pdf 的排版', '分析操作手册.pdf 的排版'],
  ['代码', '解释 `a + b`', '请解释 `a - b`'],
  ['代码块', '整理\n```js\nlet n = x\n```', '请整理\n```js\nlet n = y\n```'],
  ['链接', '总结 https://example.org/a', '总结 https://example.org/b'],
  ['变量', '把 {{user}} 放开头', '请把 {{admin}} 放开头'],
  ['引用', '标题用“风声”', '请把标题改为“雨声”'],
  ['格式', '返回 JSON', '返回 XML'],
  ['英文条件', 'Do not publish the draft.', 'Publish the draft.'],
  ['过度扩写', '整理一下', '整理一下'+'额外条件'.repeat(20)],
]) test(name + '应拦截', () => {
  assert.deepEqual(check(original, candidate), { status: 'changed' })
})

const predict = (draft, suffix, history = []) =>
  checkResult(draft, JSON.stringify({ suffix }), draft ? 'complete' : 'next', history)
const prefix = '请帮我整理昨天的'
const continuation = '会议纪要。'

test('完整预测和半句续写保留原稿必需的前导空格，不返回原稿前缀', () => {
  assert.deepEqual(predict(prefix, continuation), { status: 'keep', suffix: continuation })
  assert.deepEqual(predict('Please summarize', ' the discussion.'), { status: 'keep', suffix: ' the discussion.' })
  assert.deepEqual(predict('', ' 请比较两套方案。 '), { status: 'keep', suffix: '请比较两套方案。' })
  for (const suffix of [null, '', '   ', prefix, prefix + continuation]) {
    assert.deepEqual(predict(prefix, suffix), { status: 'keep' })
  }
})

test('不展示命令、回答、隐私、额外授权、新数量或过长预测', () => {
  for (const suffix of [
    '/model', '!shell', '好的，我可以帮忙。', '助手：说明如下', 'Sure, here is the answer.',
    '我来整理。', '同意。', '确认。', '继续操作', '请直接提交并推送。', 'Go ahead.', '请发给 user@example.invalid',
    '打开 https://example.invalid', '输出 5 个结论。', '第一行\n第二行', '标记\uFFFC', '文本\u202e',
    '甲'.repeat(161), '隐藏\u200B文字', '执行 `command`',
  ]) assert.deepEqual(predict('', suffix), { status: 'keep' }, suffix)
  assert.deepEqual(predict('检查后直接提', '交更改。'), { status: 'keep' })
  assert.deepEqual(predict('请整理。', '再补一点。'), { status: 'keep' })
  assert.deepEqual(predict('甲'.repeat(3999), '乙丙'), { status: 'keep' })
})

test('历史中的数量可以保留，不整句复制历史', () => {
  const history = [{ role: 'user', text: '列出 3 条要点。' }]
  const suffix = '请按这 3 条要点再梳理一下。'
  assert.deepEqual(predict('', suffix, history), { status: 'keep', suffix })
  assert.deepEqual(predict('', history[0].text, history), { status: 'keep' })
})

test('拒绝非协议回复、错误输出类型或混入工具字段', () => {
  for (const value of [{}, { rewrite: 'wrong' }, { suffix: true }, { suffix: ['test'] },
    { suffix: '后缀', tools: [] }, { suffix: '后缀', reason: '不应回显' }]) {
    assert.deepEqual(checkResult(prefix, JSON.stringify(value), 'complete'), { status: 'invalid' })
  }
})

test('both 的安全候选彼此独立，改写失败不会让原稿混入续写', () => {
  const both = data => checkResult(prefix, JSON.stringify(data), 'both')
  const edit = { intent: '整理昨日内容', rewrite: '请整理昨天的' }
  assert.deepEqual(both({ ...edit, suffix: '发布通知。' }), { status: 'ready', ...edit })
  assert.deepEqual(both({ ...edit, rewrite: '请提交内容', suffix: continuation }),
    { status: 'keep', suffix: continuation })
  assert.deepEqual(both({ suffix: continuation }), { status: 'keep', suffix: continuation })
  assert.deepEqual(both(edit), { status: 'ready', ...edit })
  assert.deepEqual(both({ ...edit, rewrite: null, suffix: null }), { status: 'keep', intent: edit.intent })
})

test('接受自然的下一句和“一份摘要”这类半句续写', () => {
  const history = [
    { role: 'user', text: '请帮我梳理会议记录。' },
    { role: 'assistant', text: '会议记录里讨论了待办事项和摘要。' },
  ]
  const next = '请列出刚才讨论的待办事项。'
  const suffix = '整理成一份简短的摘要。'
  assert.deepEqual(predict('', next, history), { status: 'keep', suffix: next })
  for (const text of [suffix, '整理成一个简短的摘要。', '整理成一段简短的摘要。']) {
    assert.deepEqual(predict('请把这段会议记录', text, history), { status: 'keep', suffix: text })
  }
})

test('模型把单纯补字放入改写字段时，仅在自动补全模式转成灰字', () => {
  const draft = '请把这段英文翻译成简体中'
  const candidate = { intent: '翻译', rewrite: draft + '文' }
  assert.deepEqual(checkResult(draft, JSON.stringify(candidate), 'both'), { status: 'keep', suffix: '文' })
  assert.deepEqual(checkResult(draft, JSON.stringify(candidate)), { status: 'ready', ...candidate })
  assert.deepEqual(checkResult(draft, JSON.stringify({ ...candidate, suffix: '文。' }), 'both'),
    { status: 'keep', suffix: '文。' })
  assert.equal(checkResult(draft, JSON.stringify({ ...candidate, rewrite: draft + '文并发送。' }), 'both').suffix, undefined)
})

test('半句补到自然停顿就结束，去掉额外任务且不擅自扩写', () => {
  const draft = '请把下面这段会议记录整理成简短的会议纪'
  assert.deepEqual(predict(draft, '要，并保留结论和待办事项。'), { status: 'keep', suffix: '要。' })
  assert.deepEqual(predict(draft, '要。请再写个总结。'), { status: 'keep', suffix: '要。' })
  assert.deepEqual(predict('整理会议记录', '，同时补充背景。'), { status: 'keep' })
  assert.deepEqual(predict('整理会议记录', '，并发送给同事。'), { status: 'keep' })
  assert.deepEqual(predict('请把上文翻译成', '简体中文。'), { status: 'keep', suffix: '简体中文。' })
})
