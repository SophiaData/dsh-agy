import { spawn } from 'node:child_process'
import { Buffer } from 'node:buffer'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { CodeAgentsAdapter } from '../src/runtime.ts'

const fixture = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'fake-agy-cli.mjs')

export function createFakeRuntime(scenario = 'prompt') {
  const spawns: Array<{
    options: { argv: readonly string[]; cwd: string }
    sent: string[]
    stdout: NodeJS.ReadableStream
    handle: {
      stdin: NodeJS.WritableStream
      stdout: NodeJS.ReadableStream
      collected: {
        stdout: { readFrom(offset: number): { text: string; nextOffset: number; lossy: boolean } }
        stderr: { readFrom(offset: number): { text: string; nextOffset: number; lossy: boolean } }
      }
      done: Promise<{ exitCode: number | null; signal: NodeJS.Signals | null }>
      terminate(): void
      waitForExit(): Promise<boolean>
    }
  }> = []

  const runtime = {
    spawn(options: { argv: readonly string[]; cwd: string }) {
      const child = spawn(process.execPath, [fixture], {
        cwd: options.cwd,
        env: { ...process.env, DSH_AGY_FAKE_SCENARIO: scenario },
        stdio: ['pipe', 'pipe', 'pipe'],
      })
      const sent: string[] = []
      const originalWrite = child.stdin.write.bind(child.stdin)
      child.stdin.write = ((chunk: unknown, ...rest: unknown[]) => {
        sent.push(String(chunk))
        return (originalWrite as (...args: unknown[]) => boolean)(chunk, ...rest)
      }) as typeof child.stdin.write

      let stdout = ''
      let stderr = ''
      child.stdout.on('data', chunk => { stdout += String(chunk) })
      child.stderr.on('data', chunk => { stderr += String(chunk) })
      let exited = false
      const done = new Promise<{ exitCode: number | null; signal: NodeJS.Signals | null }>(resolve => {
        child.once('close', (exitCode, signal) => {
          exited = true
          resolve({ exitCode, signal })
        })
        child.once('error', () => {
          exited = true
          resolve({ exitCode: null, signal: null })
        })
      })
      const handle = {
        stdin: child.stdin,
        stdout: child.stdout,
        collected: {
          stdout: {
            readFrom(offset: number) {
              const bytes = Buffer.from(stdout)
              const retained = bytes.subarray(offset)
              return { text: retained.toString('utf8'), nextOffset: bytes.length, lossy: offset > 0 && retained.length < bytes.length }
            },
          },
          stderr: {
            readFrom(offset: number) {
              const bytes = Buffer.from(stderr)
              const retained = bytes.subarray(offset)
              return { text: retained.toString('utf8'), nextOffset: bytes.length, lossy: offset > 0 && retained.length < bytes.length }
            },
          },
        },
        done,
        terminate() { if (!exited) child.kill() },
        waitForExit() { return done.then(() => true) },
      }
      spawns.push({ options, sent, stdout: child.stdout, handle })
      return handle
    },
  }

  return { runtime, spawns }
}

export function sentMessages(spawn: { sent: string[] }) {
  return spawn.sent.join('').split('\n').filter(Boolean).map(line => JSON.parse(line) as Record<string, any>)
}

export function createAdapterHarness(scenario: string) {
  const fake = createFakeRuntime(scenario)
  const agent = { id: 'agent-1', ctx: {}, session: { header: { cwd: process.cwd() } } }
  const ctx = {
    subprocess: fake.runtime,
    approval: { request: () => Promise.resolve('allowed-once') },
    agents: { currentInitiator: () => agent, get: () => agent },
  }
  const adapter = new CodeAgentsAdapter(ctx, { agy: 'fake-agy' })
  return { adapter, fake, agent, ctx }
}

export function options(text = 'hello', extra: Record<string, unknown> = {}) {
  return {
    provider: 'dsh-agy',
    model: 'default',
    messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] }],
    ...extra,
  } as any
}

export async function collect(iterable: AsyncIterable<unknown>) {
  const chunks: any[] = []
  for await (const chunk of iterable) chunks.push(chunk)
  return chunks
}
