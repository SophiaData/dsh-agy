import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ApprovalOutcome } from '@deepseek-ai/dsh-user-approval'
import type { GenerateOptions, LlmModelInfo, LlmProviderInfo, LlmResolvedModelInfo, PreparedAdapterCall, ResolvedRetryPolicy, StreamChunk, TokenUsage } from '@deepseek-ai/dsh-llm'
import { LlmAdapter } from '@deepseek-ai/dsh-llm'
import type { Context } from '@deepseek-ai/cordis'
import type { SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import { JsonLineProcess, type RpcInbound } from './wire.ts'
import { runProbe } from './probe.ts'

export type Backend = 'agy'
export const PROVIDER_IDS = ['dsh-agy'] as const
export const PRESET_IDS = ['agy'] as const
export function providerFor(_backend: Backend): typeof PROVIDER_IDS[number] { return 'dsh-agy' }
export function backendFor(provider: string): Backend | undefined { return provider === 'dsh-agy' ? 'agy' : undefined }

const NO_RETRY: ResolvedRetryPolicy = Object.freeze({ mode: 'normal', maxRetries: 0, retryableCodes: Object.freeze([]), initialDelayMs: 500, maxDelayMs: 10_000, jitterRatio: 0.1 })

interface SessionState {
  backend: Backend
  cwd: string
  model: string
  effort?: string
  session: BackendSession
  queue: Promise<void>
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
function textOf(value: unknown): string | undefined {
  if (typeof value === 'string') return value
  if (!isRecord(value)) return undefined
  if (typeof value.text === 'string') return value.text
  if (typeof value.delta === 'string') return value.delta
  if (isRecord(value.content) && typeof value.content.text === 'string') return value.content.text
  if (Array.isArray(value.content)) return value.content.map(textOf).filter((x): x is string => x !== undefined).join('') || undefined
  return undefined
}
function newestPrompt(messages: GenerateOptions['messages']): string {
  const message = [...messages].reverse().find(item => item.role === 'user' && (!isRecord(item.source) || item.source.kind === 'user'))
  if (message === undefined) throw new Error('dsh-agy: no direct user prompt')
  return message.content.filter((block): block is Extract<typeof block, { type: 'text' }> => block.type === 'text').map(block => block.text).join('\n').trim()
}
function asString(value: unknown): string | undefined { return typeof value === 'string' ? value : undefined }

type ObservedBlock =
  | { type: 'reasoning'; text: string }
  | { type: 'tool'; id: string; name: string; arguments: string }

function tokenUsage(value: unknown): TokenUsage | undefined {
  if (!isRecord(value)) return undefined
  const inputTokens = typeof value.input_tokens === 'number' ? value.input_tokens : typeof value.inputTokens === 'number' ? value.inputTokens : undefined
  const outputTokens = typeof value.output_tokens === 'number' ? value.output_tokens : typeof value.outputTokens === 'number' ? value.outputTokens : undefined
  if (inputTokens === undefined && outputTokens === undefined) return undefined
  return { inputTokens: inputTokens ?? 0, outputTokens: outputTokens ?? 0 }
}

const AGY_EFFORTS = ['none', 'low', 'medium', 'high', 'xhigh', 'max'] as const
function normalizeModel(model: string): string {
  return model.split('\t')[0]?.trim() || 'default'
}
function runtimeArgs(_backend: Backend, model: string, effort: string | undefined): string[] {
  const normalizedModel = normalizeModel(model)
  return [
    '--input-format', 'stream-json', '--output-format', 'stream-json',
    ...(normalizedModel !== 'default' ? ['--model', normalizedModel] : []),
    ...(effort !== undefined && AGY_EFFORTS.includes(effort as typeof AGY_EFFORTS[number]) ? ['--effort', effort] : []),
  ]
}

class BackendSession {
  readonly #backend: Backend
  readonly #cwd: string
  readonly #agent: Agent
  readonly #approval: { request(req: { agent: Agent; toolName: string; reason?: string; signal?: AbortSignal }): Promise<ApprovalOutcome> }
  readonly #process: JsonLineProcess
  #sessionId?: string
  #started = false
  #nextTextBlock = 0
  #completion: { resolve: () => void; reject: (error: Error) => void } | undefined
  #agyInit: unknown
  #exitError: Error | undefined
  #observed: ObservedBlock[] = []
  #usage: TokenUsage | undefined

  constructor(ctx: Context, backend: Backend, agent: Agent, cwd: string, executable: string, model: string, effort: string | undefined, onExit: () => void) {
    this.#backend = backend
    this.#agent = agent
    this.#cwd = cwd
    this.#approval = ctx.approval
    this.#process = new JsonLineProcess(ctx.subprocess, [executable, ...runtimeArgs(backend, model, effort)], cwd)
    this.#process.onInbound(message => {
      if (message.method === 'agy/event' && isRecord(message.params) && message.params.event === 'init') this.#agyInit = message.params
    })
    this.#process.onExit(error => {
      this.#exitError = error
      this.#completion?.reject(error)
      onExit()
    })
  }

  async start(): Promise<void> {
    if (this.#started) return
    await this.#process.start()
    if (this.#backend === 'agy') {
      const init = await this.#waitForAgyInit()
      if (!isRecord(init) || typeof init.conversation_id !== 'string') throw new Error('agy init returned no conversation id')
      this.#sessionId = init.conversation_id
    }
    this.#started = true
  }

  async #waitForAgyInit(): Promise<unknown> {
    if (this.#agyInit !== undefined) return this.#agyInit
    if (this.#exitError !== undefined) throw this.#exitError
    return new Promise((resolve, reject) => {
      const finish = (error?: Error, init?: unknown) => {
        clearTimeout(timer)
        off()
        exitOff()
        if (error === undefined) resolve(init)
        else reject(error)
      }
      const timer = setTimeout(() => finish(this.#exitError ?? new Error('dsh-agy: init timed out')), 20_000)
      timer.unref?.()
      const off = this.#process.onInbound(message => {
        if (message.method !== 'agy/event' || !isRecord(message.params) || message.params.event !== 'init') return
        finish(undefined, message.params)
      })
      const exitOff = this.#process.onExit(error => finish(error))
      if (this.#exitError !== undefined) finish(this.#exitError)
    })
  }

  async *prompt(prompt: string, signal: AbortSignal | undefined, model = 'default', reasoningEffort?: string): AsyncGenerator<StreamChunk> {
    await this.start()
    if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new Error('aborted')
    const chunks: string[] = []
    this.#observed = []
    this.#usage = undefined
    const unsubscribe = this.#process.onInbound(message => this.#handleInbound(message, chunks))
    const abort = () => { void this.#interrupt() }
    signal?.addEventListener('abort', abort, { once: true })
    try {
      {
        const completion = this.#agyCompletion(chunks)
        this.#process.send({ event: 'user', message: { content: prompt } })
        await this.#raceSignal(completion, signal)
      }
      const text = chunks.join('')
      for (const block of this.#observed) {
        const index = this.#nextTextBlock++
        if (block.type === 'reasoning') {
          yield { type: 'block-start', index, blockType: 'reasoning' }
          yield { type: 'reasoning-delta', index, text: block.text }
          yield { type: 'block-end', index, block: { type: 'reasoning', text: block.text } }
        } else {
          const heading = `[Antigravity tool progress: ${block.name} (${block.id})]\n`
          const text = heading + block.arguments
          yield { type: 'block-start', index, blockType: 'reasoning' }
          yield { type: 'reasoning-delta', index, text: heading }
          yield { type: 'reasoning-delta', index, text: block.arguments }
          yield { type: 'block-end', index, block: { type: 'reasoning', text } }
        }
      }
      if (text.length > 0) {
        const index = this.#nextTextBlock++
        yield { type: 'block-start', index, blockType: 'text' }
        yield { type: 'text-delta', index, text }
        yield { type: 'block-end', index, block: { type: 'text', text } }
      }
      if (this.#usage !== undefined) yield { type: 'usage', usage: this.#usage }
      yield { type: 'finish', reason: { kind: 'stop' } }
    } finally {
      signal?.removeEventListener('abort', abort)
      this.#completion = undefined
      unsubscribe()
    }
  }

  async close(): Promise<void> {
    this.#completion?.reject(new Error('dsh-agy: session closed'))
    await this.#process.close()
  }

  async #interrupt(): Promise<void> {
    try {
      await this.#process.close()
    } catch { /* cancellation is best effort; the owning signal remains authoritative */ }
  }

  async #raceSignal<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
    if (signal === undefined) return promise
    if (signal.aborted) { void promise.catch(() => undefined); await this.#interrupt(); throw signal.reason instanceof Error ? signal.reason : new Error('aborted') }
    return new Promise<T>((resolve, reject) => {
      const onAbort = () => { void this.#interrupt(); reject(signal.reason instanceof Error ? signal.reason : new Error('aborted')) }
      signal.addEventListener('abort', onAbort, { once: true })
      promise.then(value => { signal.removeEventListener('abort', onAbort); resolve(value) }, error => { signal.removeEventListener('abort', onAbort); reject(error) })
    })
  }

  #agyCompletion(chunks: string[]): Promise<void> {
    return new Promise((resolve, reject) => {
      let off = () => {}
      const finish = (error?: Error) => {
        this.#completion = undefined
        off()
        if (error === undefined) resolve()
        else reject(error)
      }
      off = this.#process.onInbound(message => {
        if (message.method !== 'agy/event' || !isRecord(message.params)) return
        const event = message.params
        if (event.event === 'step_update' && isRecord(event.step_update)) {
          const step = event.step_update
          const kind = asString(step.step_type)
          const text = asString(step.text_delta)
          if (kind === 'agent_response' && text !== undefined) chunks.push(text)
          if ((kind === 'thought' || kind === 'reasoning') && text !== undefined) this.#observed.push({ type: 'reasoning', text })
          if (kind === 'tool') {
            const toolInfo = isRecord(step.tool_info) ? step.tool_info : {}
            const id = String(step.step_index ?? this.#observed.length)
            const name = asString(step.tool_name) ?? asString(toolInfo.name) ?? 'tool'
            if (step.state === 'ACTIVE') this.#observed.push({ type: 'tool', id, name, arguments: JSON.stringify(toolInfo.parameters ?? {}) })
          }
          const usage = tokenUsage(step.usage)
          if (usage !== undefined) this.#usage = usage
        }
        if (event.event !== 'result' || !isRecord(event.result)) return
        if (event.result.status === 'SUCCESS') finish()
        else finish(new Error(typeof event.result.error === 'string' ? event.result.error : 'agy turn failed'))
      })
      this.#completion = { resolve: () => finish(), reject: (error: Error) => finish(error) }
    })
  }

  #handleInbound(message: RpcInbound, chunks: string[]): void {
    if (message.method === 'session/update') {
      const params = isRecord(message.params) ? message.params : {}
      const update = isRecord(params.update) ? params.update : params
      const kind = asString(update.sessionUpdate)
      if (kind === 'agent_message_chunk') {
        const text = textOf(update.content)
        if (text !== undefined) chunks.push(text)
      }
      return
    }
    if (message.id !== undefined) {
      if (message.method === 'session/request_permission') {
        const params = isRecord(message.params) ? message.params : {}
        const reason = textOf(params.reason) ?? textOf(params.command) ?? textOf(params.description)
        void this.#approval.request({ agent: this.#agent, toolName: 'Antigravity permission request', ...(reason === undefined ? {} : { reason }) }).then(outcome => {
          this.#process.respond(message.id!, { outcome: { outcome: outcome === 'allowed-once' ? 'approved' : 'cancelled' } })
        }).catch(() => { this.#process.respond(message.id!, { outcome: { outcome: 'cancelled' } }) })
        return
      }
      this.#process.respondError(message.id, -32601, `Unsupported upstream request: ${message.method}`)
      return
    }
  }
}

interface UpdateWaiter {
  resolve: () => void
  reject: (error: Error) => void
  signal?: AbortSignal
  abort?: () => void
}

interface AdapterCoordinator {
  current?: CodeAgentsAdapter | undefined
  updating: boolean
  waiters: Set<UpdateWaiter>
}

const COORDINATOR_KEY = Symbol.for('@sophiadata-ai/dsh-agy.adapter-coordinator')

function coordinator(): AdapterCoordinator {
  const holder = globalThis as Record<symbol, AdapterCoordinator | undefined>
  return holder[COORDINATOR_KEY] ??= { updating: false, waiters: new Set() }
}

function notifyUpdateWaiters(shared: AdapterCoordinator): void {
  for (const waiter of [...shared.waiters]) waiter.resolve()
}

export class CodeAgentsAdapter extends LlmAdapter {
  readonly #ctx: Context
  readonly #executables: Partial<Record<Backend, string>>
  readonly #agents = new Map<string, SessionState>()
  readonly #modelCache = new Map<string, { expiresAt: number; value?: readonly LlmModelInfo[]; pending?: Promise<readonly LlmModelInfo[]> }>()
  #activeRequests = 0
  #closed = false
  constructor(ctx: Context, executables: Partial<Record<Backend, string>>) {
    super()
    this.#ctx = ctx
    this.#executables = executables
    const shared = coordinator()
    shared.current = this
    notifyUpdateWaiters(shared)
  }

  providerInfo(provider: string): LlmProviderInfo { return { id: provider, name: 'Antigravity CLI' } }
  providerRetryPolicy(): ResolvedRetryPolicy { return NO_RETRY }
  async listModels(provider: string): Promise<readonly LlmModelInfo[]> {
    const backend = backendFor(provider)
    const executable = backend === undefined ? undefined : this.#executables[backend]
    if (backend === undefined || executable === undefined) return []
    const cached = this.#modelCache.get(provider)
    if (cached?.pending !== undefined) return cached.pending
    if (cached?.value !== undefined && cached.expiresAt > Date.now()) return cached.value
    const fallback = this.#fallbackModels(provider)
    const pending = this.#loadModels(provider, executable).then(value => {
      const loaded = [fallback[0]!, ...value.filter(entry => entry.id !== 'default')]
      this.#modelCache.set(provider, { expiresAt: Date.now() + 60_000, value: loaded })
      return loaded
    }, () => {
      this.#modelCache.set(provider, { expiresAt: Date.now() + 60_000, value: fallback })
      return fallback
    })
    this.#modelCache.set(provider, { expiresAt: Date.now() + 60_000, value: fallback, pending })
    return pending
  }

  #fallbackModels(provider: string): readonly LlmModelInfo[] { return [{ provider, id: 'default', name: 'Antigravity default', inputModalities: ['text'] }] }

  async #loadModels(provider: string, executable: string): Promise<readonly LlmModelInfo[]> {
    const result = await runProbe(this.#ctx.subprocess, [executable, 'models'], this.#cwdForProbe())
    return result.stdout.split(/\r?\n/).map(line => line.trim()).filter(Boolean).flatMap(line => {
      const [rawId, ...name] = line.split(/\t+|\s{2,}/)
      const id = rawId?.trim()
      if (!id) return []
      return [{ provider, id, name: name.join('  ').trim() || id, inputModalities: ['text'] as const, reasoning: { efforts: AGY_EFFORTS.map(effort => ({ id: effort, name: effort })) } } as LlmModelInfo]
    })
  }

  #cwdForProbe(): string { return process.cwd() }
  async resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    const normalizedModel = normalizeModel(model)
    const entries = await this.listModels(provider)
    const selected = entries.find(entry => entry.id === normalizedModel) ?? entries[0]
    if (selected === undefined) return { provider, id: normalizedModel, name: this.providerInfo(provider).name, inputModalities: ['text'] }
    return normalizedModel === 'default' ? { ...selected, id: 'default' } as LlmResolvedModelInfo : selected as LlmResolvedModelInfo
  }
  async prepareCall(provider: string, model: string): Promise<PreparedAdapterCall> {
    return { model: await this.resolveModel(provider, model), stream: options => this.stream(options) }
  }

  isIdle(): boolean { return this.#activeRequests === 0 }

  beginReload(): (() => void) | undefined {
    const shared = coordinator()
    if (this.#closed || shared.updating || shared.current !== this || this.#activeRequests > 0) return undefined
    shared.updating = true
    let released = false
    return () => {
      if (released) return
      released = true
      shared.updating = false
      notifyUpdateWaiters(shared)
    }
  }

  async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const shared = coordinator()
    while (shared.updating) await this.#waitForUpdate(options.signal)
    const current = shared.current
    if (current === undefined) throw new Error('dsh-agy: adapter is closed')
    if (current !== this) {
      yield* current.stream(options)
      return
    }
    if (this.#closed) throw new Error('dsh-agy: adapter is closed')
    this.#activeRequests += 1
    try {
      yield* this.#runStream(options)
    } finally {
      this.#activeRequests -= 1
    }
  }

  #waitForUpdate(signal: AbortSignal | undefined): Promise<void> {
    const shared = coordinator()
    return new Promise((resolve, reject) => {
      const cleanup = (resolved: boolean, error?: Error) => {
        shared.waiters.delete(waiter)
        if (signal !== undefined && waiter.abort !== undefined) signal.removeEventListener('abort', waiter.abort)
        if (resolved) resolve()
        else reject(error)
      }
      const waiter: UpdateWaiter = {
        resolve: () => cleanup(true),
        reject: error => cleanup(false, error),
        ...(signal === undefined ? {} : { signal }),
      }
      if (signal !== undefined) {
        waiter.abort = () => cleanup(false, signal.reason instanceof Error ? signal.reason : new Error('aborted'))
        if (signal.aborted) {
          waiter.abort()
          return
        }
        signal.addEventListener('abort', waiter.abort, { once: true })
      }
      shared.waiters.add(waiter)
    })
  }

  async *#runStream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const backend = backendFor(options.provider)
    if (backend === undefined) throw new Error(`dsh-agy: unsupported provider ${options.provider}`)
    const agent = this.#ctx.agents.currentInitiator() ?? (options.sessionId === undefined ? undefined : this.#ctx.agents.get(options.sessionId))
    if (agent === undefined) throw new Error('dsh-agy: model request has no owning agent')
    const cwd = this.#cwd(agent)
    const key = String(agent.id)
    let state = this.#agents.get(key)
    const model = normalizeModel(options.model || 'default')
    const effort = options.reasoningEffort
    if (state === undefined || state.backend !== backend || state.cwd !== cwd || state.model !== model || state.effort !== effort) {
      if (state !== undefined) await state.session.close().catch(() => undefined)
      const executable = this.#executables[backend]
      if (executable === undefined) throw new Error(`dsh-agy: ${backend} CLI is not available`)
       let session!: BackendSession
        session = new BackendSession(this.#ctx, backend, agent, cwd, executable, model, effort, () => { if (this.#agents.get(key)?.session === session) this.#agents.delete(key) })
        state = effort === undefined
          ? { backend, cwd, model, session, queue: Promise.resolve() }
          : { backend, cwd, model, effort, session, queue: Promise.resolve() }
        this.#agents.set(key, state)
    }
    if (state === undefined) throw new Error('dsh-agy: session state was not initialized')
    const session = state.session
    let release!: () => void
    const previous = state.queue
    state.queue = new Promise(resolve => { release = resolve })
    await previous
    try { yield* session.prompt(newestPrompt(options.messages), options.signal, model, options.reasoningEffort) } finally { release() }
  }

  async disposeAgent(agentId: string): Promise<void> {
    const state = this.#agents.get(agentId)
    if (state === undefined) return
    this.#agents.delete(agentId)
    await state.session.close().catch(() => undefined)
  }

  async close(): Promise<void> {
    this.#closed = true
    const shared = coordinator()
    if (shared.current === this) shared.current = undefined
    for (const state of this.#agents.values()) await state.session.close().catch(() => undefined)
    this.#agents.clear()
  }

  #cwd(agent: Agent): string {
    const value = (agent as Agent & { session?: { header?: { cwd?: string } } }).session?.header?.cwd
    return typeof value === 'string' && value.length > 0 ? value : process.cwd()
  }
}
