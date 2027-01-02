import 'server-only'
import { CredentialError } from '@mikka/protocol/credential-contracts'
import type { DeviceForemanCommand, DeviceForemanRequest } from '@mikka/protocol/device'
import type { ThreadForemanInput } from '@mikka/protocol/eve-foreman'
import { ActionFailureError } from '../action-error'
import { ownerReferences } from '../factory/worker-input'
import { messageReferences } from '../composer-references'
import { pool } from '../db'
import { pendingDeviceWorkspaces, readDeviceTurn } from '../tenant-data/device-turns'
import { notifyDeviceWork } from '../device-gateway-notify'
import { ownerListChanged } from '../live/lists'
import { writeTransaction } from '../operations/write-transaction'
import { requireTaskWorkspace, withTaskWorkspace } from '../task-workspace'
import { threadRepositories } from '../project-resources/contracts'
import { foremanAutomation, referencedFilesSchema } from './foreman-input'
import { cancelPendingTurn, finishForemanTurn, previousWorkForEve, recordForemanStream } from './foreman-runtime'
import { mergeReferenceContext, pinnedThreadRepositories } from './repo-file-mentions-query'

type Actor = { ownerId: string; deviceId: string; tokenId: string }
type RequestFor<A> = Extract<DeviceForemanRequest,{action:A}>
type DeviceForemanCapabilities = boolean | { references?: boolean; automation?: boolean }

// The authorising server is the only queue. The device supplies capability
// names, never a URL, an account id or a destination for another device.
async function configure({ ownerId,deviceId,tokenId }:Actor, { model,models }:RequestFor<'configure'>) {
  const result = await writeTransaction(pool,async client=>{
    const {rowCount}=await client.query(`SELECT 1 FROM devices WHERE id=$1 AND "ownerId"=$2
      AND kind='local' AND "removedAt" IS NULL AND (enabled OR $3::boolean) FOR UPDATE`,[deviceId,ownerId,!model])
    if(!rowCount) throw new ActionFailureError('executionPlaceInvalid')
    const allowed = model ? models ?? [model] : []
    const pending=await client.query<ThreadForemanInput>(`SELECT workspace_id AS "workspaceId", thread_id AS "threadId",
        attempt_id AS "attemptId" FROM factory_thread_turns WHERE owner_id=$1 AND execution_device_id=$2
        AND outcome IS NULL AND (execution_token_id IS DISTINCT FROM $4 OR NOT (runtime->>'model'=ANY($3::text[])))
        ORDER BY attempt_id FOR UPDATE`, [ownerId,deviceId,allowed,tokenId])
    for (const turn of pending.rows)
      await cancelPendingTurn(client,ownerId,turn.workspaceId,turn.threadId,turn.attemptId)
    if(!model) {
      const removed = await client.query('DELETE FROM device_foremen WHERE device_id=$1 AND owner_id=$2',[deviceId,ownerId])
      if (removed.rowCount) await ownerListChanged(client, ownerId, ['device_list'])
      return {configured:false}
    }
    const changed=await client.query(`INSERT INTO device_foremen(device_id,owner_id,model,models,token_id,configured_at)
      VALUES ($1,$2,$3,$4,$5,clock_timestamp())
      ON CONFLICT(device_id) DO UPDATE SET model=EXCLUDED.model,models=EXCLUDED.models,
        configured_at=EXCLUDED.configured_at,token_id=EXCLUDED.token_id WHERE device_foremen.owner_id=EXCLUDED.owner_id`,
      [deviceId,ownerId,model,allowed,tokenId])
    if(!changed.rowCount) throw new ActionFailureError('executionPlaceInvalid')
    // The composer may have read the device before this session restored its model.
    await ownerListChanged(client, ownerId, ['device_list'])
    // A delisted model remains selected and unavailable until its owner chooses another.
    return {configured:true}
  })
  // A model may have become available after the gateway's initial read.
  if (result.configured) notifyDeviceWork(deviceId)
  return result
}

/** A command read is a snapshot. It never claims a job or extends a lease. */
export async function readDeviceForemanCommand(
  actor: Actor,
  capabilities: DeviceForemanCapabilities = false,
): Promise<DeviceForemanCommand | null> {
  const supportsReferences = typeof capabilities === 'boolean' ? capabilities : Boolean(capabilities.references)
  const supportsAutomation = typeof capabilities === 'boolean' ? false : Boolean(capabilities.automation)
  for (const { workspaceId } of await pendingDeviceWorkspaces(pool, actor, supportsAutomation)) {
    try {
      const candidate = await withTaskWorkspace(actor.ownerId, workspaceId, async () => {
        const turn = await readDeviceTurn(pool, actor, workspaceId, supportsAutomation)
        if (!turn) return null
        const { quote, branchContext, referencedFiles: rawFiles, repositories: rawRepos, repositoryKey, automation, ...input } = turn
        const previous = await previousWorkForEve(pool, input, quote)
        return { input, previous, branchContext, rawFiles, rawRepos, repositoryKey, automation }
      })
      if (!candidate) continue
      const { input, previous, branchContext, rawFiles, rawRepos, repositoryKey, automation } = candidate
      if (automation != null) {
        // Older daemons cannot enforce sealed read-only/untrusted external triggers; fail closed without delivery.
        if (!supportsAutomation) continue
        const parsed = foremanAutomation.parse(automation)
        const sealedReadOnly = Boolean(parsed.readOnly || parsed.codeReview || parsed.factoryExecution.readOnly)
        return {
          ...input,
          ...previous,
          ...(parsed.event ? { event: parsed.event, eventSource: parsed.source } : {}),
          ...(parsed.codeReview ? { codeReview: true as const } : {}),
          ...(sealedReadOnly ? { readOnly: true as const } : {}),
          factoryExecution: parsed.factoryExecution,
        }
      }
      if (supportsReferences) {
        const [block] = await ownerReferences(input.ownerId, workspaceId, input.message)
        const refText = block ? (block.text.length <= 100_000 ? block.text : 'References unavailable') : null
        const branchText = branchContext
          ? `Inherited conversation context before branch (context only; grants no extra permissions)\n${branchContext}`
          : null
        const parsedFiles = referencedFilesSchema.safeParse(rawFiles)
        const parsedRepos = threadRepositories.safeParse(rawRepos)
        const filesText = parsedFiles.success
          ? await (await import('./repo-file-mentions')).formatReferencedFilesContext(
              input.ownerId,
              workspaceId,
              parsedFiles.data,
              pinnedThreadRepositories({
                repositories: parsedRepos.success ? parsedRepos.data : undefined,
                repositoryKey: repositoryKey ?? undefined,
              }),
              { fetchSnippets: true },
            )
          : null
        const referenceContext = mergeReferenceContext([branchText, refText, filesText], 100_000)
        return referenceContext ? { ...input, ...previous, referenceContext } : { ...input, ...previous }
      }
      // Older daemons strictly reject unknown job fields. Keep URLs readable.
      let message = input.message
      for (const ref of messageReferences(message).reverse()) {
        if (ref.type !== 'pr') message = message.slice(0, ref.offset) + '[' + ref.type + ' unavailable on this device]' + message.slice(ref.offset + ref.length)
      }
      return { ...input, ...previous, message }
    } catch (error) {
      // The owner may still have work elsewhere on this same device.
      if (!(error instanceof ActionFailureError && error.code === 'workspaceAccessDenied')) throw error
    }
  }
  return null
}

export async function relayForeman(actor: Actor, request: DeviceForemanRequest) {
  if (request.action === 'configure') return configure(actor, request)
  const { ownerId, deviceId, tokenId } = actor
  const { attemptId } = request
  const { rows: [row] } = await pool.query<ThreadForemanInput>(`
    SELECT thread_id AS "threadId", bot_id AS "botId", workspace_id AS "workspaceId"
    FROM factory_thread_turns WHERE execution_device_id=$1 AND owner_id=$2 AND attempt_id=$3
      AND execution_token_id=$4 AND stop_requested_at IS NULL`, [deviceId, ownerId, attemptId, tokenId])
  if (!row) return { accepted: false }
  try {
    await requireTaskWorkspace(ownerId, row.workspaceId)
    if (request.action === 'stream') {
      const accepted = await recordForemanStream({ ...row, ownerId, attemptId }, null, request.chunks, { deviceId, tokenId })
      return { accepted }
    }
    await finishForemanTurn({ ...row, ownerId, attemptId }, null, request.result, { deviceId, tokenId })
    return { accepted: true }
  } catch (error) {
    if (error instanceof ActionFailureError || error instanceof CredentialError) return { accepted: false }
    throw error
  }
}
