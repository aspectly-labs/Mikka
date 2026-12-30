import 'server-only'
import { randomUUID } from 'node:crypto'
import type { Pool, PoolClient } from 'pg'
import { z } from 'zod'
import { ActionFailureError } from './action-error'
import { MODEL_ROUTING_EFFORTS, MODEL_SERVICE_TIERS, type ModelRoutingEffort, type ModelServiceTier } from './model-routing'
import { entryKey, sourceId as entrySourceId, type OrderHarness, type RunLocation, type StoredEntry } from './model-order-plan'
import { orderCandidates, readOrder, type OrderScope } from './model-order-candidates'

const harnessSchema = z.enum(['claude_code', 'codex'])
const effortSchema = z.enum(MODEL_ROUTING_EFFORTS)
const serviceTierSchema = z.enum(MODEL_SERVICE_TIERS)
const candidateInput = z.object({
  harness: harnessSchema,
  model: z.string().trim().min(1).max(128),
  source: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('subscription'), connectionId: z.uuid() }),
    z.object({ kind: z.literal('api_key'), keyId: z.uuid() }),
  ]),
})

export type OrderChange =
  /** `at`: where the first added entry goes (undo of 移出列表 puts it back); the end by default. */
  | { kind: 'add'; entries: z.infer<typeof candidateInput>[]; at?: number }
  | { kind: 'remove'; id: string }
  /** The whole list, or one Agent's rows in their new order. */
  | { kind: 'reorder'; ids: string[] }
  | { kind: 'location'; location: RunLocation }
  | { kind: 'autoRouting'; enabled: boolean }
  /** 优先使用的 Agent: which Agent's list the page shows and dispatch runs; no row moves. */
  | { kind: 'preferred'; harness: OrderHarness }
  /** Default reasoning effort for Settings > Models default model picker. */
  | { kind: 'effort'; effort: ModelRoutingEffort }
  /** Default serving speed tier (standard / fast / ultrafast) for Settings > Models. */
  | { kind: 'serviceTier'; serviceTier: ModelServiceTier }
  /** One row's Agent, for a model both Agents run. */
  | { kind: 'harness'; id: string; harness: OrderHarness }

async function applySettingChange(client: PoolClient, scope: OrderScope, change: OrderChange): Promise<boolean> {
  if (change.kind === 'location') {
    const location = z.enum(['cloud', 'local']).parse(change.location)
    await client.query(`INSERT INTO model_order_settings ("ownerId","workspaceId",location) VALUES ($1,$2,$3)
      ON CONFLICT ("ownerId","workspaceId") DO UPDATE SET location=EXCLUDED.location,"updatedAt"=now()`, [scope.ownerId, scope.workspaceId, location])
    return true
  }
  if (change.kind === 'autoRouting') {
    const enabled = z.boolean().parse(change.enabled)
    await client.query(`INSERT INTO model_order_settings ("ownerId","workspaceId","autoModelRouting") VALUES ($1,$2,$3)
      ON CONFLICT ("ownerId","workspaceId") DO UPDATE SET "autoModelRouting"=EXCLUDED."autoModelRouting","updatedAt"=now()`, [scope.ownerId, scope.workspaceId, enabled])
    return true
  }
  if (change.kind === 'preferred') {
    const preferred = harnessSchema.parse(change.harness)
    await client.query(`INSERT INTO model_order_settings ("ownerId","workspaceId","preferredHarness") VALUES ($1,$2,$3)
      ON CONFLICT ("ownerId","workspaceId") DO UPDATE SET "preferredHarness"=EXCLUDED."preferredHarness","updatedAt"=now()`, [scope.ownerId, scope.workspaceId, preferred])
    // Each Agent keeps its own rows and order; switching only picks which list the page shows and dispatch runs.
    return true
  }
  if (change.kind === 'effort') {
    const effort = effortSchema.parse(change.effort)
    await client.query(`INSERT INTO model_order_settings ("ownerId","workspaceId","defaultEffort") VALUES ($1,$2,$3)
      ON CONFLICT ("ownerId","workspaceId") DO UPDATE SET "defaultEffort"=EXCLUDED."defaultEffort","updatedAt"=now()`, [scope.ownerId, scope.workspaceId, effort])
    return true
  }
  if (change.kind === 'serviceTier') {
    const serviceTier = serviceTierSchema.parse(change.serviceTier)
    await client.query(`INSERT INTO model_order_settings ("ownerId","workspaceId","defaultServiceTier") VALUES ($1,$2,$3)
      ON CONFLICT ("ownerId","workspaceId") DO UPDATE SET "defaultServiceTier"=EXCLUDED."defaultServiceTier","updatedAt"=now()`, [scope.ownerId, scope.workspaceId, serviceTier])
    return true
  }
  return false
}

/**
 * One change to the list or 运行位置, in one transaction under a per-scope
 * lock. The first change to an untouched list stores the default it showed,
 * then applies the change. An add must be one of the person's candidates now.
 */
export async function changeOrder(
  pool: Pool,
  scope: OrderScope,
  change: OrderChange,
): Promise<void> {
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`model-order:${scope.ownerId}:${scope.workspaceId}`])
    if (await applySettingChange(client, scope, change)) {
      await client.query('COMMIT')
      return
    }
    const candidates = change.kind === 'add' || change.kind === 'harness' ? await orderCandidates(client, scope) : undefined
    const current = await readOrder(client, scope, candidates)
    let entries = current.entries
    if (!current.customized) {
      // Store what the person saw, under real ids, before changing it.
      const ids = new Map(entries.map(entry => [entry.id, randomUUID()]))
      entries = entries.map(entry => ({ ...entry, id: ids.get(entry.id)! }))
      if (change.kind === 'remove' || change.kind === 'harness') change = { ...change, id: ids.get(change.id) ?? change.id }
      if (change.kind === 'reorder') change = { ...change, ids: change.ids.map(id => ids.get(id) ?? id) }
    }
    if (change.kind === 'add') {
      const available = new Set(candidates?.map(entryKey))
      const have = new Set(entries.map(entryKey))
      const added: StoredEntry[] = []
      for (const raw of z.array(candidateInput).min(1).max(100).parse(change.entries)) {
        const key = entryKey(raw)
        if (!available.has(key)) throw new ActionFailureError('executionModelUnknown')
        if (!have.has(key)) { added.push({ id: randomUUID(), harness: raw.harness, model: raw.model, source: raw.source }); have.add(key) }
      }
      const at = change.at === undefined ? entries.length : Math.min(entries.length, z.number().int().min(0).parse(change.at))
      entries = [...entries.slice(0, at), ...added, ...entries.slice(at)]
    } else if (change.kind === 'harness') {
      // The same model and credential on the other Agent: it must be offered there, and not listed there already.
      const harness = harnessSchema.parse(change.harness), id = change.id
      const entry = entries.find(item => item.id === id)
      if (!entry) throw new ActionFailureError('executionRuleNotFound')
      const next = { ...entry, harness }
      if (!candidates?.some(candidate => entryKey(candidate) === entryKey(next))) throw new ActionFailureError('executionModelUnknown')
      if (entries.some(item => item.id !== id && entryKey(item) === entryKey(next))) throw new ActionFailureError('executionRuleOrderInvalid')
      entries = entries.map(item => item.id === id ? next : item)
    } else if (change.kind === 'remove') {
      const before = entries.length, removed = change.id
      entries = entries.filter(entry => entry.id !== removed)
      if (entries.length === before) throw new ActionFailureError('executionRuleNotFound')
    } else if (change.kind === 'reorder') {
      const ids = z.array(z.string().min(1).max(200)).parse(change.ids)
      if (new Set(ids).size !== ids.length || ids.some(id => !entries.some(entry => entry.id === id))) throw new ActionFailureError('executionRuleOrderInvalid')
      // One Agent's list (the page shows one at a time): its rows take each other's places; the other Agent's stay put.
      const moved = new Set(ids)
      const harness = entries.find(entry => entry.id === ids[0])?.harness
      const whole = ids.length === entries.length
      if (!whole && (entries.some(entry => entry.harness === harness) && entries.filter(entry => entry.harness === harness).length !== ids.length
        || ids.some(id => entries.find(entry => entry.id === id)!.harness !== harness))) throw new ActionFailureError('executionRuleOrderInvalid')
      const next = ids.map(id => entries.find(entry => entry.id === id)!)
      entries = whole ? next : entries.map(entry => moved.has(entry.id) ? next.shift()! : entry)
    }
    await client.query('DELETE FROM model_order_entries WHERE "ownerId"=$1 AND "workspaceId"=$2', [scope.ownerId, scope.workspaceId])
    if (entries.length) {
      const rows = entries.map(({ id, harness, model, source }, position) => ({
        id, position, harness, model, sourceKind: source.kind, sourceId: entrySourceId(source),
      }))
      await client.query(`INSERT INTO model_order_entries (id,"ownerId","workspaceId",position,harness,model,"sourceKind","sourceId")
        SELECT e.id,$1,$2,e.position,e.harness,e.model,e."sourceKind",e."sourceId"
        FROM jsonb_to_recordset($3::jsonb) AS e(id uuid,position integer,harness text,model text,"sourceKind" text,"sourceId" uuid)`,
        [scope.ownerId, scope.workspaceId, JSON.stringify(rows)])
    }
    await client.query(`INSERT INTO model_order_settings ("ownerId","workspaceId",customized) VALUES ($1,$2,true)
      ON CONFLICT ("ownerId","workspaceId") DO UPDATE SET customized=true,"updatedAt"=now()`, [scope.ownerId, scope.workspaceId])
    await client.query('COMMIT')
  } catch (error) {
    // boundary-fallback: preserve primary transaction error if PostgreSQL connection already closed before ROLLBACK
    await client.query('ROLLBACK').catch(() => {})
    throw error
  } finally {
    client.release()
  }
}
