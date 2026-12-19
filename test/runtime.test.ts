import assert from 'node:assert/strict'
import test from 'node:test'
import { collect, createAdapterHarness, options, sentMessages } from './helpers.ts'

test('runtime reports an active request until the stream is closed', async t => {
  const { adapter } = createAdapterHarness('prompt')
  t.after(async () => { await adapter.close() })

  assert.equal(adapter.isIdle(), true)
  const stream = adapter.stream(options('active'))
  assert.equal(adapter.isIdle(), true)
  const first = await stream.next()
  assert.equal(first.done, false)
  assert.equal(adapter.isIdle(), false)
  assert.equal(adapter.beginReload(), undefined)
  await stream.return(undefined)
  assert.equal(adapter.isIdle(), true)

  const release = adapter.beginReload()
  assert.ok(release)
  assert.equal(adapter.beginReload(), undefined)
  const queued = collect(adapter.stream(options('queued')))
  release()
  await queued
  await collect(adapter.stream(options('resumed')))
})

test('runtime hands requests queued during an update to the replacement adapter', async t => {
  const first = createAdapterHarness('prompt')
  const release = first.adapter.beginReload()
  assert.ok(release)
  const queued = collect(first.adapter.stream(options('queued before upgrade')))
  const second = createAdapterHarness('prompt')
  t.after(async () => {
    await second.adapter.close()
    await first.adapter.close()
  })

  release()
  const chunks = await queued
  assert.equal(first.fake.spawns.length, 0)
  assert.equal(second.fake.spawns.length, 1)
  assert.equal(chunks.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.text).join(''), 'prompt:queued before upgrade')
})

test('runtime parses single-tab model rows', async t => {
  const { adapter } = createAdapterHarness('models-tab')
  t.after(async () => { await adapter.close() })

  const models = await adapter.listModels('dsh-agy')
  const model = models.find(entry => entry.id === 'gemini-helium-xhigh')
  assert.equal(model?.id, 'gemini-helium-xhigh')
  assert.equal(model?.name, 'Gemini Helium (XHigh)')
  assert.ok(models.every(entry => !entry.id.includes('\t')))

  const resolved = await adapter.resolveModel('dsh-agy', 'gemini-helium-xhigh\tGemini Helium (XHigh)')
  assert.equal(resolved.id, 'gemini-helium-xhigh')
  assert.equal(resolved.name, 'Gemini Helium (XHigh)')
})

test('runtime parses multi-space model rows', async t => {
  const { adapter } = createAdapterHarness('models-spaces')
  t.after(async () => { await adapter.close() })

  const models = await adapter.listModels('dsh-agy')
  const model = models.find(entry => entry.id === 'gemini-4-hydrogen-xhigh')
  assert.equal(model?.id, 'gemini-4-hydrogen-xhigh')
  assert.equal(model?.name, 'Gemini Hydrogen (XHigh)')
  assert.ok(models.every(entry => !entry.id.includes('\t')))
})

test('runtime normalizes legacy tabbed model ids before launching agy', async t => {
  const { adapter, fake } = createAdapterHarness('prompt')
  t.after(async () => { await adapter.close() })

  const legacyModel = 'gemini-helium-xhigh\tGemini Helium (XHigh)'
  await collect(adapter.stream(options('first', { model: legacyModel })))
  await collect(adapter.stream(options('second', { model: 'gemini-helium-xhigh' })))

  assert.equal(fake.spawns.length, 1)
  const argv = fake.spawns[0]!.options.argv
  const modelFlag = argv.indexOf('--model')
  assert.notEqual(modelFlag, -1)
  assert.equal(argv[modelFlag + 1], 'gemini-helium-xhigh')
  assert.equal(argv.includes(legacyModel), false)
})

test('runtime ignores injected reminders and forwards the latest real user prompt', async t => {
  const { adapter, fake } = createAdapterHarness('prompt')
  t.after(async () => { await adapter.close() })

  const chunks = await collect(adapter.stream(options('ignored', {
    messages: [
      { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'older prompt' }] },
      { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'remember 7391' }] },
      { role: 'user', source: { kind: 'system-reminder' }, content: [{ type: 'text', text: 'injected reminder' }] },
    ],
  })))

  const user = sentMessages(fake.spawns[0]).find(message => message.event === 'user')
  assert.deepEqual(user?.message, { content: 'remember 7391' })
  assert.equal(chunks.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.text).join(''), 'prompt:remember 7391')
  assert.equal(chunks.at(-1).type, 'finish')
})

test('runtime reports agy tool progress as reasoning without executable tool-call blocks', async t => {
  const { adapter } = createAdapterHarness('tools')
  t.after(async () => { await adapter.close() })

  const chunks = await collect(adapter.stream(options('tools')))
  const starts = chunks.filter(chunk => chunk.type === 'block-start')
  assert.equal(starts.filter(chunk => chunk.blockType === 'text').length, 1)
  assert.equal(starts.filter(chunk => chunk.blockType === 'reasoning').length, 2)
  assert.equal(starts.filter(chunk => chunk.blockType === 'tool-call').length, 0)
  assert.equal(chunks.filter(chunk => chunk.type === 'tool-call-delta').length, 0)
  assert.equal(chunks.filter(chunk => chunk.type === 'block-end' && chunk.block.type === 'tool-call').length, 0)

  const progress = chunks.find(chunk => chunk.type === 'block-end' && chunk.block.type === 'reasoning' && chunk.block.text.startsWith('[Antigravity tool progress:'))
  assert.ok(progress)
  assert.equal(progress.block.text, '[Antigravity tool progress: read_file (4)]\n{"path":"a.ts"}')
  assert.deepEqual(
    chunks.filter(chunk => chunk.type === 'reasoning-delta' && chunk.index === progress.index).map(chunk => chunk.text),
    ['[Antigravity tool progress: read_file (4)]\n', '{"path":"a.ts"}'],
  )
  assert.equal(chunks.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.text).join(''), 'hello world')
  assert.equal(chunks.filter(chunk => chunk.type === 'usage').length, 1)
  assert.equal(chunks.at(-1).type, 'finish')
})

test('runtime surfaces exit code, signal and stderr tail when agy exits abnormally', async t => {
  const { adapter } = createAdapterHarness('crash')
  t.after(async () => { await adapter.close() })

  await assert.rejects(collect(adapter.stream(options('crash'))), error => {
    assert.equal(error.message, 'dsh-agy process exited (exitCode: 17, signal: null): fatal: authentication expired')
    return true
  })
})

test('runtime surfaces the process exit error when agy exits before init', async t => {
  const { adapter } = createAdapterHarness('init-crash')
  t.after(async () => { await adapter.close() })

  await assert.rejects(collect(adapter.stream(options('init crash'))), error => {
    assert.equal(error.message, 'dsh-agy process exited (exitCode: 19, signal: null): fatal: init authentication expired')
    return true
  })
})
