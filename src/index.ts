import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type {} from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-agent-preset-registry'
import type {} from '@deepseek-ai/dsh-host-webserver'
import type {} from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-subprocess'
import type {} from '@deepseek-ai/dsh-user-approval'
import { CodeAgentsAdapter, PROVIDER_IDS } from './runtime.ts'
import { registerUsageRoute } from './usage.ts'

export const name = 'llm-agy'
export const inject = ['llm', 'agents', 'subprocess', 'agentPresets', 'approval', 'webServer']
export interface Config { agyPath?: string }
export const Config: z<Config> = z.object({ agyPath: z.string().default('') })
export async function apply(ctx: Context, config: Config): Promise<void> {
  const agy = config.agyPath ? config.agyPath : await ctx.subprocess.resolveExecutable('agy').catch(() => undefined)
  if (agy === undefined) throw new Error('dsh-agy: agy CLI is not available')
  const adapter = new CodeAgentsAdapter(ctx, { agy })
  void adapter.listModels('dsh-agy')
  const dispose = ctx.llm.registerAdapter([...PROVIDER_IDS], adapter)
  await registerUsageRoute(ctx, agy)
  ctx.on('agent/disposed', async ({ agent }) => { await adapter.disposeAgent(agent.id as string) })
  ctx.effect(() => async () => { dispose(); await adapter.close() }, 'dsh-agy: runtime')
}
