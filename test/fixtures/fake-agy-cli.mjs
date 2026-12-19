import readline from 'node:readline'

const scenario = process.env.DSH_AGY_FAKE_SCENARIO ?? 'prompt'
const input = readline.createInterface({ input: process.stdin })
const modelsOutput = scenario === 'models-tab'
  ? 'gemini-helium-xhigh\tGemini Helium (XHigh)\n'
  : scenario === 'models-spaces'
    ? 'gemini-4-hydrogen-xhigh  Gemini Hydrogen (XHigh)\n'
    : undefined

if (modelsOutput !== undefined) {
  await new Promise(resolve => process.stdout.write(modelsOutput, () => resolve()))
  process.exit(0)
}

function send(value) {
  process.stdout.write(`${JSON.stringify(value)}\n`)
}

function step(stepUpdate) {
  send({ event: 'step_update', step_update: { conversation_id: 'conversation-test', ...stepUpdate } })
}

function finish() {
  send({
    event: 'result',
    result: {
      conversation_id: 'conversation-test',
      status: 'SUCCESS',
      response: 'OK',
      num_turns: 1,
    },
  })
}

if (scenario === 'init-crash') {
  process.stderr.write('fatal: init authentication expired\n')
  process.exit(19)
}

send({ event: 'init', conversation_id: 'conversation-test' })

input.on('line', line => {
  if (line.trim().length === 0) return
  const message = JSON.parse(line)
  if (message.event !== 'user') return

  if (scenario === 'tools') {
    step({ step_index: 1, state: 'ACTIVE', step_type: 'agent_response', text_delta: 'hello ' })
    step({ step_index: 2, state: 'ACTIVE', step_type: 'thought', text_delta: 'think-' })
    step({
      step_index: 4,
      state: 'ACTIVE',
      step_type: 'tool',
      tool_name: 'read_file',
      tool_info: { name: 'read_file', parameters: { path: 'a.ts' } },
    })
    step({
      step_index: 4,
      state: 'DONE',
      step_type: 'tool',
      tool_name: 'read_file',
      tool_info: { name: 'read_file', parameters: { path: 'a.ts' } },
    })
    step({
      step_index: 1,
      state: 'DONE',
      step_type: 'agent_response',
      text_delta: 'world',
      usage: { input_tokens: 3, output_tokens: 2 },
    })
    finish()
    return
  }

  if (scenario === 'crash') {
    process.stderr.write('fatal: authentication expired\n')
    process.exit(17)
  }

  const prompt = typeof message.message?.content === 'string' ? message.message.content : ''
  step({ step_index: 1, state: 'ACTIVE', step_type: 'agent_response', text_delta: `prompt:${prompt}` })
  finish()
})
