const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/
const repository = /^v2\/github\.com\/[a-z0-9_.-]+\/[a-z0-9_.-]+$/i
// One number, no tiers (as Capy's Pro): concurrent task machines per workspace.
// A machine runs as long as Mikka 额度 pays for it (decision 2026-11-15-1900 rule 7);
// the API's prepaid lease (expiresAt) is its only deadline.
export const WORKSPACE_MACHINES = 25
export const CHECKPOINT_TIME_MS = 60_000

// The provider machine catalogue is a wire fact shared by the application quota
// gate, private API ingress and task-sandbox Worker. Pricing and quota policy
// remain application-owned; the Worker trusts its service binding to mint only
// provisionable grants.
export const TASK_MACHINE_SIZES = {
  'standard-1': { vcpu: 0.5, gib: 4 },
  'standard-2': { vcpu: 1, gib: 6 },
  'standard-3': { vcpu: 2, gib: 8 },
  'standard-4': { vcpu: 4, gib: 12 },
  'standard-4-16': { vcpu: 4, gib: 16 },
}
const MACHINE_SIZES = new Set(Object.keys(TASK_MACHINE_SIZES))

// Only the Mikka API service binding may construct this lease after checking the
// frozen product run. It is never accepted from a browser or an Actions issuer.
const hex = /^[0-9a-f]{64}$/
export function requiredCheckpoint(value) {
  if (!value || typeof value.instanceId !== 'string' || typeof value.id !== 'string' || typeof value.sha256 !== 'string' ||
      !hex.test(value.instanceId) || !uuid.test(value.id) || !hex.test(value.sha256)) {
    throw new Error('Invalid task machine grant')
  }
  return {instanceId:value.instanceId,id:value.id,sha256:value.sha256}
}

export function verifyCheckpoint(required, instanceId, saved) {
  if (required && (required.instanceId !== instanceId || required.id !== saved?.id || required.sha256 !== saved?.sha256)) {
    throw new Error('Original task checkpoint is unavailable')
  }
}

export function portableReceipt(value) {
  if (!value || !Number.isSafeInteger(value.size) || value.size <= 0 ||
      typeof value.sha256 !== 'string' || !hex.test(value.sha256) ||
      typeof value.headSha !== 'string' || !/^[a-f0-9]{40}$/.test(value.headSha)) throw Error('Invalid task machine grant')
  return { size: value.size, sha256: value.sha256, headSha: value.headSha }
}

export function machineGrant(input) {
  if (!input || typeof input.ownerId !== 'string' || !input.ownerId || input.ownerId.length > 256 ||
      ![input.workspaceId, input.taskId, input.runId, input.operationId].every(v => typeof v === 'string' && uuid.test(v)) ||
      typeof input.repositoryKey !== 'string' || input.repositoryKey.length > 320 || !repository.test(input.repositoryKey) ||
      !Number.isSafeInteger(input.expiresAt) || (input.metered !== undefined && input.metered !== true) ||
      (input.archiveOnly !== undefined && (input.archiveOnly !== true || input.expiresAt !== 0)) ||
      (input.portableWorkspace !== undefined && input.requiredCheckpoint !== undefined) ||
      (input.size !== undefined && (typeof input.size !== 'string' || !MACHINE_SIZES.has(input.size)))) throw new Error('Invalid task machine grant')
  const { ownerId, workspaceId, taskId, runId, operationId, expiresAt } = input
  return { ownerId, workspaceId, taskId, repositoryKey: input.repositoryKey.toLowerCase(), runId, operationId, expiresAt,
    ...(input.size === undefined ? {} : {size: input.size}),
    ...(input.metered === true ? {metered: true} : {}),
    ...(input.archiveOnly === true ? {archiveOnly: true} : {}),
    ...(input.portableWorkspace === undefined ? {} : {portableWorkspace:portableReceipt(input.portableWorkspace)}),
    ...(input.requiredCheckpoint === undefined ? {} : {requiredCheckpoint:requiredCheckpoint(input.requiredCheckpoint)}) }
}

export const workspaceName = ({ ownerId, workspaceId, taskId, repositoryKey }) =>
  JSON.stringify([ownerId, workspaceId, taskId, repositoryKey])

export function sameGrant(a, b) {
  return Boolean(a && b && workspaceName(a) === workspaceName(b) && a.runId === b.runId && a.operationId === b.operationId)
}

export function liveUntil(grant, now) {
  if (grant.expiresAt <= now) throw new Error('Task machine lease expired')
  return grant.expiresAt
}
