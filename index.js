import { BlockAssembler, createUserMessage } from '@deepseek-ai/dsh-llm'
import { instructions, modelInput, checkResult } from './policy.js'

export const name = 'prompt-assist'
export const inject = ['llm', 'connection']

function response(status, body) {
  return Response.json(body, { status, headers: { 'cache-control': 'no-store' } })
}

function validId(value) {
  return typeof value === 'string' && !!value.trim() && value.length <= 256 && !/[\x00-\x1f]/.test(value)
}

async function generate(llm, { provider, model }, input, signal) {
  const { draft, mode = 'rewrite', history } = input
  const maxTokens = mode === 'next' || mode === 'complete' ? 512 : 4608
  signal.throwIfAborted()
  const call = await llm.prepareCall({ provider, model, maxTokens }, signal,
    (controls, info) => {
      const effort = info.reasoning?.efforts?.[0]?.id
      return effort === undefined ? controls : { ...controls, reasoningEffort: effort }
    })
  signal.throwIfAborted()
  const message = createUserMessage({
    content: [{ type: 'text', text: JSON.stringify(input) }],
    source: { kind: 'dsh-prompt-assist' },
  })
  const stream = call.stream({ ...call.config, system: instructions[mode], messages: [message], signal })
  const assembler = new BlockAssembler()
  let finish
  for await (const chunk of stream) {
    signal.throwIfAborted()
    if (finish !== undefined) return { status: 'invalid' }
    assembler.push(chunk)
    if (chunk.type === 'finish') finish = chunk.reason.kind
  }
  signal.throwIfAborted()
  // BlockAssembler.finish alone falls back to "stop" for an interrupted stream.
  if (finish !== 'stop') return { status: finish === 'error' ? 'model' : 'incomplete' }
  const blocks = assembler.blocks()
  if (blocks.some(block => block.type !== 'text' && block.type !== 'reasoning')) return { status: 'invalid' }
  const text = blocks.filter(block => block.type === 'text').map(block => block.text).join('')
  return checkResult(draft, text, mode, history)
}

export function apply(ctx) {
  const lifetime = new AbortController()
  ctx.effect(() => () => lifetime.abort())
  // DSH Connection admits only the owner to exact Fetch routes, and ties the
  // request signal to disconnects. Never log provider errors or drafts.
  ctx.connection.fetch.register({
    path: '/api/dsh-prompt-assist/preview',
    methods: ['POST'],
    requestBody: 'buffered',
    async fetch(request) {
      if (request.headers.get('content-type')?.split(';')[0].trim() !== 'application/json') {
        return response(415, { status: 'input' })
      }
      let value
      try {
        const body = await request.text()
        if (body.length > 26000) return response(413, { status: 'input' })
        value = JSON.parse(body)
      } catch { return response(400, { status: 'input' }) }
      if (!validId(value?.provider) || !validId(value?.model)) {
        return response(400, { status: 'input' })
      }
      const input = modelInput(value)
      if (!input) return response(400, { status: 'input' })
      if (input.mode === 'next' && !input.history) return response(200, { status: 'keep' })
      const deadline = AbortSignal.timeout(input.mode === 'next' || input.mode === 'complete' ? 12000 : 35000)
      const signal = AbortSignal.any([request.signal, lifetime.signal, deadline])
      try {
        const result = await generate(ctx.llm, value, input, signal)
        return response(200, result)
      } catch {
        return response(503, { status: deadline.aborted ? 'timeout' : 'model' })
      }
    },
  })
}
