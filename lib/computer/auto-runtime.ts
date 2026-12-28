import { readBotTaskRuntime, readDefaultBot } from '@/lib/tenant-data/bot-ownership'
import 'server-only'
import type { Pool } from 'pg'
import { causeFields } from '@mikka/protocol/coded-error'
import { DEFAULT_BOT_SHAPE } from '../bot-shapes'

type Actor = { userId: string; workspaceId: string }

/** Route to an active Bot in this workspace. Seed a normal Bot on first use only;
 * a display name, including "Coordinator", never grants access or overrides history. */
export async function ensureCoordinatorBot(pool: Pool, actor: Actor) {
  const found = (await readDefaultBot(pool, actor)).rows[0]
  if (found) return found.botId
  const { createOwnedBot } = await import('../bot-create')
  const bot = await createOwnedBot({ ownerId: actor.userId, workspaceId: actor.workspaceId }, { name: 'Coordinator', shape: DEFAULT_BOT_SHAPE }, { seed: true })
  return bot.id
}

/** The bot's own task runtime is registered on first use. A fresh official
 * task container initializes its workspace and receives runtime credentials.
 * Registration never starts, connects to or changes the parent's VM. */
export async function ensureBotCloudRuntime(pool: Pool, actor: Actor, botId: string, target: { harness: string }) {
  if (!['auto', 'codex', 'claude_code'].includes(target.harness)) return null
  let runtime = await readBotTaskRuntime(pool, actor, botId, target.harness)
  if (!runtime) {
    try { await (await import('./task-runtime')).ensureBotTaskRuntime(pool, actor, botId) }
    catch (error) {
      console.warn('[auto-runtime] bot runtime registration failed', { causes: causeFields(error) })
      return null
    }
    runtime = await readBotTaskRuntime(pool, actor, botId, target.harness)
  }
  // An existing runtime with a mismatched repository must fail closed without re-registration.
  return runtime?.repoId ? { ...runtime, repoId: runtime.repoId } : null
}
