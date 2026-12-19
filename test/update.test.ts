import assert from 'node:assert/strict'
import test from 'node:test'
import { selectUpdateVersion, startAutoUpdate } from '../src/update.ts'

const hmr = { runExclusive: async (task: () => Promise<unknown>) => task(), reconcileProfile: async () => ({}) }

async function waitFor(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 1_000
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error('timed out waiting for automatic update')
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}

test('automatic update installs the highest compatible stable version once', async t => {
  let installs = 0
  let release = 0
  const stop = startAutoUpdate({
    packageName: '@sophiadata-ai/dsh-agy',
    initialDelayMs: 0,
    intervalMs: 60_000,
    getHmr: () => hmr,
    getPluginManager: () => ({
      async listBundles() { return [{ name: '@sophiadata-ai/dsh-agy', update: 'registry' }] },
      async listVersions() {
        return {
          status: 'listed',
          installed: '0.2.1',
          versions: [
            { version: '0.2.3' },
            { version: '0.2.5' },
            { version: '0.3.0-rc.1' },
            { version: '0.2.4', incompatible: { reason: 'host' } },
          ],
        }
      },
      async updateBundle() {
        installs += 1
        return { result: { application: 'applied' } }
      },
    }),
    beginUpdate: () => () => { release += 1 },
  })
  t.after(stop)

  await waitFor(() => installs === 1)
  assert.equal(installs, 1)
  assert.equal(release, 1)
})

test('automatic update waits when a model request is active', async t => {
  let installs = 0
  const stop = startAutoUpdate({
    packageName: '@sophiadata-ai/dsh-agy',
    initialDelayMs: 0,
    intervalMs: 60_000,
    getHmr: () => hmr,
    getPluginManager: () => ({
      async listBundles() { return [{ name: '@sophiadata-ai/dsh-agy', update: 'registry' }] },
      async listVersions() { return { status: 'listed', installed: '0.2.1', versions: [{ version: '0.2.3' }] } },
      async updateBundle() { installs += 1; return { result: { application: 'applied' } } },
    }),
    beginUpdate: () => undefined,
  })
  t.after(stop)

  await new Promise(resolve => setTimeout(resolve, 50))
  assert.equal(installs, 0)
})

test('automatic update reports a non-live installation without crashing', async t => {
  let warnings = 0
  let release = 0
  const stop = startAutoUpdate({
    packageName: '@sophiadata-ai/dsh-agy',
    initialDelayMs: 0,
    intervalMs: 60_000,
    getHmr: () => hmr,
    getPluginManager: () => ({
      async listBundles() { return [{ name: '@sophiadata-ai/dsh-agy', update: 'registry' }] },
      async listVersions() { return { status: 'listed', installed: '0.2.1', versions: [{ version: '0.2.3' }] } },
      async updateBundle() { return { result: { application: 'restart-required' } } },
    }),
    beginUpdate: () => () => { release += 1 },
    logger: { warn: () => { warnings += 1 } },
  })
  t.after(stop)

  await waitFor(() => warnings === 1)
  assert.equal(release, 1)
})

test('version selection ignores prereleases, incompatible versions and downgrades', () => {
  assert.equal(selectUpdateVersion('0.2.1', [
    { version: '0.2.10' },
    { version: '1.0.0-rc.1' },
    { version: '2.0.0', incompatible: { reason: 'host' } },
    { version: '0.2.0' },
  ]), '0.2.10')
  assert.equal(selectUpdateVersion('0.2.1', [{ version: '1.0.0-beta.1' }]), undefined)
})

test('version selection accepts build metadata and ignores prerelease versions', () => {
  assert.equal(selectUpdateVersion('0.2.1', [
    { version: '0.2.2-rc.1' },
    { version: '0.2.2+build-1' },
  ]), '0.2.2+build-1')
})

test('automatic update requires a compatible profile HMR service', async t => {
  let lookups = 0
  const stop = startAutoUpdate({
    packageName: '@sophiadata-ai/dsh-agy',
    initialDelayMs: 0,
    intervalMs: 60_000,
    getHmr: () => ({ runExclusive: () => Promise.resolve() }),
    getPluginManager: () => ({
      async listBundles() { return [{ name: '@sophiadata-ai/dsh-agy', update: 'registry' }] },
      async listVersions() { lookups += 1; return { status: 'listed', installed: '0.2.1', versions: [{ version: '0.2.3' }] } },
      async updateBundle() { return { result: { application: 'applied' } } },
    }),
    beginUpdate: () => () => {},
  })
  t.after(stop)

  await new Promise(resolve => setTimeout(resolve, 50))
  assert.equal(lookups, 0)
})

test('automatic update silently skips a plugin manager without listBundles', async t => {
  let lookups = 0
  let installs = 0
  const stop = startAutoUpdate({
    packageName: '@sophiadata-ai/dsh-agy',
    initialDelayMs: 0,
    intervalMs: 10,
    getHmr: () => hmr,
    getPluginManager: () => ({
      async listVersions() {
        lookups += 1
        return { status: 'listed', installed: '0.2.1', versions: [{ version: '0.2.3' }] }
      },
      async updateBundle() {
        installs += 1
        return { result: { application: 'applied' } }
      },
    }),
    beginUpdate: () => () => {},
  })
  t.after(stop)

  await new Promise(resolve => setTimeout(resolve, 50))
  assert.equal(lookups, 0)
  assert.equal(installs, 0)
})

test('automatic update backs off after a failed or unlisted version discovery', async () => {
  const verify = async (listVersions: () => Promise<unknown>): Promise<void> => {
    let lookups = 0
    const stop = startAutoUpdate({
      packageName: '@sophiadata-ai/dsh-agy',
      initialDelayMs: 0,
      intervalMs: 10,
      retryMs: 500,
      listIntervalMs: 5_000,
      getHmr: () => hmr,
      getPluginManager: () => ({
        async listBundles() { return [{ name: '@sophiadata-ai/dsh-agy', update: 'registry' }] },
        async listVersions() {
          lookups += 1
          return listVersions()
        },
        async updateBundle() { return { result: { application: 'applied' } } },
      }),
      beginUpdate: () => () => {},
    })
    try {
      await waitFor(() => lookups === 1)
      await new Promise(resolve => setTimeout(resolve, 80))
      assert.equal(lookups, 1)
    } finally {
      stop()
    }
  }

  await verify(async () => ({ status: 'refused' }))
  await verify(async () => { throw new Error('registry unavailable') })
})

test('automatic update does not start after it is stopped during version lookup', async t => {
  let installs = 0
  let resolveLookup!: (value: unknown) => void
  let signal: AbortSignal | undefined
  const stop = startAutoUpdate({
    packageName: '@sophiadata-ai/dsh-agy',
    initialDelayMs: 0,
    getHmr: () => hmr,
    getPluginManager: () => ({
      async listBundles() { return [{ name: '@sophiadata-ai/dsh-agy', update: 'registry' }] },
      listVersions(_name: string, _options?: Record<string, unknown>, lookupSignal?: AbortSignal) {
        signal = lookupSignal
        return new Promise(resolve => { resolveLookup = resolve }) as any
      },
      async updateBundle() { installs += 1; return { result: { application: 'applied' } } },
    }),
    beginUpdate: () => () => {},
  })
  await new Promise(resolve => setTimeout(resolve, 20))
  stop()
  assert.equal(signal?.aborted, true)
  resolveLookup({ status: 'listed', installed: '0.2.1', versions: [{ version: '0.2.3' }] })
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.equal(installs, 0)
})

test('automatic update skips packages that the host cannot update from a registry', async t => {
  let lookups = 0
  let installs = 0
  const stop = startAutoUpdate({
    packageName: '@sophiadata-ai/dsh-agy',
    initialDelayMs: 0,
    getHmr: () => hmr,
    getPluginManager: () => ({
      async listBundles() { return [{ name: '@sophiadata-ai/dsh-agy', update: 'git' }] },
      async listVersions() { lookups += 1; return { status: 'listed', installed: '0.2.1', versions: [{ version: '0.2.3' }] } },
      async updateBundle() { installs += 1; return { result: { application: 'applied' } } },
    }),
    beginUpdate: () => () => {},
  })
  t.after(stop)

  await new Promise(resolve => setTimeout(resolve, 50))
  assert.equal(lookups, 0)
  assert.equal(installs, 0)
})
