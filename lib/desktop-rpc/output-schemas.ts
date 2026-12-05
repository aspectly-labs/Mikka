import { z } from 'zod'
import type { DesktopActionName } from './schemas'

const object = z.strictObject
const uuid = z.uuid()

const desktopSession = object({
  user: object({
    id: z.string().min(1).max(200),
    name: z.string().max(200),
    email: z.string().max(320),
    image: z.string().max(2048).nullable(),
    emailVerified: z.boolean(),
  }),
  session: object({ id: z.string().min(1).max(200) }),
})

const dispatchedTaskReceipt = object({
  version: z.literal(1),
  taskId: uuid,
  identifier: z.string().min(1).max(100),
  dispatch: object({ sourceEventId: uuid, botId: uuid }),
})

/** Producer-owned output contracts for the vertical slices whose clients already
 * depend on a stable wire shape. Actions absent from this map are legacy unfrozen
 * outputs tracked by scripts/check-desktop-output-schemas.mjs; new RPC actions
 * may not enter that unfrozen set. */
export const desktopActionOutputSchemas: Partial<Record<DesktopActionName, z.ZodType>> = {
  'desktop.session': desktopSession.nullable(),
  'desktop.accounts': z.array(object({ id: z.string().min(1).max(200), providerId: z.string().min(1).max(200) })).max(100),
  'issues.getDispatchedTaskReceipt': dispatchedTaskReceipt.nullable(),
  'agents.stopRun': object({ stoppedRunIds: z.array(uuid).max(500) }),
  'artifacts.getArtifactText': z.string().nullable(),
}
