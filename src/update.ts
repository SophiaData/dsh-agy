interface PluginVersion {
  version?: unknown
  incompatible?: unknown
}

interface VersionList {
  status?: unknown
  installed?: unknown
  versions?: unknown
  registry?: unknown
}

interface BundleInfo {
  name?: unknown
  update?: unknown
}

interface UpdateResult {
  result?: {
    changed?: unknown
    application?: unknown
  }
}

interface PluginManager {
  listBundles(options?: { names?: readonly string[] }): Promise<unknown>
  listVersions(name: string, options?: Record<string, unknown>, signal?: AbortSignal): Promise<VersionList>
  updateBundle(name: string, version: string, options?: Record<string, unknown>): Promise<UpdateResult>
}

interface UpdateLogger {
  info?: (message: string) => void
  warn?: (message: string) => void
}

export interface AutoUpdateOptions {
  packageName: string
  getPluginManager: () => unknown
  getHmr: () => unknown
  beginUpdate: () => (() => void) | undefined
  intervalMs?: number
  listIntervalMs?: number
  initialDelayMs?: number
  retryMs?: number
  maxRetryMs?: number
  logger?: UpdateLogger
}

function asPluginManager(value: unknown): PluginManager | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const candidate = value as Record<string, unknown>
  return typeof candidate.listBundles === 'function'
    && typeof candidate.listVersions === 'function'
    && typeof candidate.updateBundle === 'function'
    ? value as PluginManager
    : undefined
}

function hasProfileHmr(value: unknown): boolean {
  if (typeof value !== 'object' || value === null) return false
  const candidate = value as Record<string, unknown>
  return typeof candidate.runExclusive === 'function' && typeof candidate.reconcileProfile === 'function'
}

interface Semver {
  major: number
  minor: number
  patch: number
  prerelease: boolean
}

function parseVersion(value: string): Semver | undefined {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(value)
  if (match === null) return undefined
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] !== undefined,
  }
}

function compareVersions(left: Semver, right: Semver): number {
  for (const key of ['major', 'minor', 'patch'] as const) {
    if (left[key] !== right[key]) return left[key] > right[key] ? 1 : -1
  }
  if (left.prerelease === right.prerelease) return 0
  return left.prerelease ? -1 : 1
}

export function selectUpdateVersion(installed: string, versions: readonly PluginVersion[]): string | undefined {
  const current = parseVersion(installed)
  if (current === undefined) return undefined
  let selected: { version: string; parsed: Semver } | undefined
  for (const entry of versions) {
    if (typeof entry.version !== 'string' || entry.incompatible !== undefined) continue
    const parsed = parseVersion(entry.version)
    if (parsed === undefined || parsed.prerelease || compareVersions(parsed, current) <= 0) continue
    if (selected === undefined || compareVersions(parsed, selected.parsed) > 0) selected = { version: entry.version, parsed }
  }
  return selected?.version
}

export function startAutoUpdate(options: AutoUpdateOptions): () => void {
  const intervalMs = options.intervalMs ?? 60_000
  const initialDelayMs = options.initialDelayMs ?? 30_000
  const listIntervalMs = options.listIntervalMs ?? 60 * 60 * 1_000
  const retryMs = options.retryMs ?? 60 * 60 * 1_000
  const maxRetryMs = options.maxRetryMs ?? 24 * 60 * 60 * 1_000
  let stopped = false
  let running = false
  let retry: { version: string; at: number; delay: number } | undefined
  let activeLookup: AbortController | undefined
  let discovered: { installed: string; versions: PluginVersion[]; registry?: string } | undefined
  let nextDiscoveryAt = 0

  const scheduleRetry = (version: string): void => {
    const delay = retry?.version === version ? Math.min(maxRetryMs, retry.delay * 2) : retryMs
    retry = { version, at: Date.now() + delay, delay }
  }
  const deferDiscovery = (delay: number): void => {
    nextDiscoveryAt = Math.max(nextDiscoveryAt, Date.now() + delay)
  }

  const check = async (): Promise<void> => {
    if (stopped || running) return
    if (!hasProfileHmr(options.getHmr())) return
    const manager = asPluginManager(options.getPluginManager())
    if (manager === undefined) return
    running = true
    let releaseOuter: (() => void) | undefined
    let attemptedVersion: string | undefined
    let discovering = false
    try {
      const now = Date.now()
      if (now >= nextDiscoveryAt) {
        discovering = true
        discovered = undefined
        const bundles = await manager.listBundles({ names: [options.packageName] })
        if (stopped) return
        const bundle = Array.isArray(bundles)
          ? (bundles as BundleInfo[]).find(entry => entry.name === options.packageName)
          : undefined
        if (bundle?.update !== 'registry') {
          discovered = undefined
          nextDiscoveryAt = now + listIntervalMs
          return
        }
        activeLookup = new AbortController()
        const listed = await manager.listVersions(options.packageName, {}, activeLookup.signal)
        if (stopped) return
        if (listed.status !== 'listed' || typeof listed.installed !== 'string' || !Array.isArray(listed.versions)) {
          deferDiscovery(retryMs)
          return
        }
        discovered = {
          installed: listed.installed,
          versions: listed.versions as PluginVersion[],
          ...(typeof listed.registry === 'string' ? { registry: listed.registry } : {}),
        }
        nextDiscoveryAt = now + listIntervalMs
        discovering = false
      }
      if (discovered === undefined) return
      const candidate = selectUpdateVersion(discovered.installed, discovered.versions)
      if (candidate === undefined) return
      if (retry?.version === candidate && now < retry.at) return
      releaseOuter = options.beginUpdate()
      if (releaseOuter === undefined) return
      if (stopped) return
      attemptedVersion = candidate
      options.logger?.info?.(`dsh-agy: updating ${discovered.installed} -> ${candidate}`)
      const updated = await manager.updateBundle(
        options.packageName,
        candidate,
        discovered.registry === undefined ? undefined : { registry: discovered.registry },
      )
      const application = updated.result?.application
      if (application !== 'applied') {
        scheduleRetry(candidate)
        options.logger?.warn?.(`dsh-agy: automatic update to ${candidate} did not apply (${String(application ?? 'unknown')})`)
      } else {
        retry = undefined
        discovered = undefined
        nextDiscoveryAt = Date.now() + listIntervalMs
      }
    } catch (error) {
      if (stopped) return
      const message = error instanceof Error ? error.message : String(error)
      if (discovering) deferDiscovery(retryMs)
      else if (attemptedVersion !== undefined) scheduleRetry(attemptedVersion)
      options.logger?.warn?.(`dsh-agy: automatic update failed: ${message}`)
    } finally {
      activeLookup = undefined
      discovering = false
      running = false
      releaseOuter?.()
    }
  }

  const first = setTimeout(() => { void check() }, initialDelayMs)
  first.unref?.()
  const timer = setInterval(() => { void check() }, intervalMs)
  timer.unref?.()
  return () => {
    stopped = true
    activeLookup?.abort()
    clearTimeout(first)
    clearInterval(timer)
  }
}
