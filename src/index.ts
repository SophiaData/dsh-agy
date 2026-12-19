import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type {} from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-agent-preset-registry'
import type {} from '@deepseek-ai/dsh-host-webserver'
import type {} from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-subprocess'
import type {} from '@deepseek-ai/dsh-user-approval'
import { CodeAgentsAdapter, PROVIDER_IDS } from './runtime.ts'
import { startAutoUpdate } from './update.ts'
import { registerUsageRoute } from './usage.ts'

export const name = 'llm-agy'
export const inject = ['llm', 'agents', 'subprocess', 'agentPresets', 'approval', 'webServer']
type HostContext = Context & {
  get?: (name: string) => unknown
  logger?: { info?: (message: string) => void; warn?: (message: string) => void }
}
export interface Config { agyPath?: string; autoUpdate?: boolean }
export const Config: z<Config> = z.object({ agyPath: z.string().default(''), autoUpdate: z.boolean().default(true) })
export async function apply(ctx: Context, config: Config): Promise<void> {
  const agy = config.agyPath ? config.agyPath : await ctx.subprocess.resolveExecutable('agy').catch(() => undefined)
  if (agy === undefined) throw new Error('dsh-agy: agy CLI is not available')
  const adapter = new CodeAgentsAdapter(ctx, { agy })
  void adapter.listModels('dsh-agy')
  const dispose = ctx.llm.registerAdapter([...PROVIDER_IDS], adapter)
  await registerUsageRoute(ctx, agy)
  const host = ctx as HostContext
  const stopAutoUpdate = config.autoUpdate === false ? () => {} : startAutoUpdate({
    packageName: '@sophiadata-ai/dsh-agy',
    getPluginManager: () => host.get?.('pluginManager'),
    getHmr: () => host.get?.('hmr'),
    beginUpdate: () => adapter.beginReload(),
    ...(host.logger === undefined ? {} : { logger: host.logger }),
  })
  ctx.on('agent/disposed', async ({ agent }) => { await adapter.disposeAgent(agent.id as string) })
  ctx.effect(() => async () => { stopAutoUpdate(); dispose(); await adapter.close() }, 'dsh-agy: runtime')
}
