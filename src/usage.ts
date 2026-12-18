import type { Context } from '@deepseek-ai/cordis'
import type { SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import { runProbe } from './probe.ts'
function parseJsonTail(text: string): unknown {
  for (const line of text.split(/\r?\n/).map(x => x.trim()).filter(Boolean).reverse()) { try { return JSON.parse(line) as unknown } catch { /* continue */ } }
  throw new Error('dsh-agy: usage command returned no JSON')
}
export async function readAgyUsage(runtime: Pick<SubprocessRuntime, 'spawn'>, executable: string, cwd: string): Promise<unknown> {
  return parseJsonTail((await runProbe(runtime, [executable, 'usage', '--json'], cwd)).stdout)
}
export async function readAgyCapabilities(runtime: Pick<SubprocessRuntime, 'spawn'>, executable: string, cwd: string): Promise<unknown> {
  const [models, help] = await Promise.all([
    runProbe(runtime, [executable, 'models'], cwd),
    runProbe(runtime, [executable, '--help'], cwd),
  ])
  return {
    models: models.stdout.split(/\r?\n/).map(line => line.trim()).filter(Boolean),
    cliHelp: help.stdout,
  }
}
export async function registerUsageRoute(ctx: Context, executable: string): Promise<void> {
  ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: '/plugins/dsh-agy/usage', handler: async (req, res) => {
    if (req.method !== 'GET') { res.writeHead(405); res.end(); return }
    const value = await readAgyUsage(ctx.subprocess, executable, process.cwd()).catch(error => ({ error: error instanceof Error ? error.message : String(error) }))
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }); res.end(JSON.stringify({ fetchedAt: Date.now(), agy: value }))
  } }), 'dsh-agy: usage route')
  ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: '/plugins/dsh-agy/capabilities', handler: async (req, res) => {
    if (req.method !== 'GET') { res.writeHead(405); res.end(); return }
    const value = await readAgyCapabilities(ctx.subprocess, executable, process.cwd()).catch(error => ({ error: error instanceof Error ? error.message : String(error) }))
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }); res.end(JSON.stringify({ fetchedAt: Date.now(), provider: 'agy', capabilities: value }))
  } }), 'dsh-agy: capabilities route')
}
