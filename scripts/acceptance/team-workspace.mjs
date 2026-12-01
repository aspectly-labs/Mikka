/** Normal same-account team selection for the shared production acceptance account.
 * By default the account makes its own temporary team through the normal API for
 * this run, and the team is deleted afterwards (releaseTemporaryTeam), or by the next
 * run's sweep if this run never got that far. Nothing depends on another person's
 * account or on data a cleanup can remove (2026-12-01: a cleanup removed the person
 * whose admin membership used to identify the shared team, and every check failed).
 * An environment that keeps a fixture team (staging) passes the SHA-256 of that team's
 * admin's address (never the address itself) as policyAdminEmailSha256, or sets
 * SMOKE_POLICY_ADMIN_EMAIL_SHA256. The API proves active admin membership, not
 * workspace creator/owner identity. */
import { createHash, randomBytes } from 'node:crypto'
import { decode, DESKTOP_RPC_VERSION } from '../../lib/desktop-rpc/wire.ts'

const UUID_SOURCE = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'
const UUID = new RegExp('^' + UUID_SOURCE + '$')
const TEMPORARY_TEAM = /^Smoke run (\d{8}T\d{4}Z) [0-9a-f]{12}$/
const canonicalUuid = value => typeof value === 'string' && value.length === 36 && UUID.test(value)
const DETAILS = new Set(['owner_identity', 'workspace_read', 'team_missing', 'team_ambiguous',
  'team_identity', 'candidate_read', 'candidate_identity', 'team_admin_missing', 'team_admin_ambiguous',
  'switch_request', 'switch_response', 'workspace_changed', 'session_read', 'session_changed',
  'temporary_team_create', 'temporary_team_cleanup', 'unknown'])

export class TeamWorkspaceError extends Error {
  constructor(detail, { cause } = {}) {
    super('team_workspace_failed', { cause })
    this.name = 'TeamWorkspaceError'
    this.code = 'team_workspace_failed'
    this.detail = DETAILS.has(detail) ? detail : 'unknown'
  }
}
const check = (ok, detail) => { if (!ok) throw new TeamWorkspaceError(detail) }

export function publicTeamWorkspaceFailure(error) {
  return { code: 'team_workspace_failed',
    detail: error instanceof TeamWorkspaceError ? error.detail : 'unknown' }
}

export function isTeamWorkspaceReadPath(path) {
  return path === '/mikka/api/workspace' || typeof path === 'string' &&
    path.startsWith('/mikka/api/workspace?workspace=') && canonicalUuid(path.slice('/mikka/api/workspace?workspace='.length))
}

export function isTeamWorkspaceSwitchRequest(body) {
  return body && typeof body === 'object' && !Array.isArray(body)
    && Object.keys(body).length === 3 && body.version === DESKTOP_RPC_VERSION
    && body.action === 'workspace.switchWorkspace' && Array.isArray(body.args)
    && body.args.length === 1 && canonicalUuid(body.args[0])
}

/** Every RPC team selection may send: a switch, or creating or deleting a run's own temporary team. */
export function isTeamWorkspaceRpc(body) {
  if (isTeamWorkspaceSwitchRequest(body)) return true
  if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length !== 3
    || body.version !== DESKTOP_RPC_VERSION || !Array.isArray(body.args)) return false
  if (body.action === 'workspace.createWorkspace') {
    const [team] = body.args
    return body.args.length === 1 && team && typeof team === 'object' && Object.keys(team).length === 2
      && TEMPORARY_TEAM.test(team.name ?? '') && /^smoke-run-\d{8}t\d{4}-[0-9a-f]{12}$/.test(team.slug ?? '')
  }
  return body.action === 'workspace-settings.deleteWorkspace' && body.args.length === 2
    && canonicalUuid(body.args[0]) && TEMPORARY_TEAM.test(body.args[1] ?? '')
}

/** The two ways a team can be chosen, as reported in evidence. */
export function isKnownTeamSelection(basis, attribution) {
  return basis === 'temporary-team-for-this-run' && attribution === 'acceptance-account-own-team'
    || basis === 'unique-active-admin-identity-match' && attribution === 'configured-fixture-admin-digest'
}

const SHA256 = /^[a-f0-9]{64}$/

function policyAdmins(settings, ownerId, detail, policy) {
  check(Array.isArray(settings.members) && settings.members.every(member =>
    member && typeof member.userId === 'string' && member.userId.length > 0 &&
    typeof member.email === 'string' && member.email.trim().length > 0 &&
    ['member', 'admin'].includes(member.role) && ['active', 'suspended'].includes(member.status)) &&
    new Set(settings.members.map(member => member.userId)).size === settings.members.length, detail)
  return settings.members.filter(member => member.userId !== ownerId && member.role === 'admin' &&
    member.status === 'active' && createHash('sha256').update(member.email.trim().toLowerCase()).digest('hex') === policy)
}

/** json uses the caller's existing origin, credentials, time budget and cookie handling.
 * It returns the HTTP JSON value. No cookie is fabricated or copied by this helper.
 * Candidate query UUIDs come only from this request's authorized choices list. */
export async function selectTeamWorkspace({ ownerId, json, onSelected,
  policyAdminEmailSha256 = process.env.SMOKE_POLICY_ADMIN_EMAIL_SHA256 || undefined, now = Date.now }) {
  check(typeof ownerId === 'string' && ownerId.length > 0 && typeof json === 'function', 'owner_identity')
  check(policyAdminEmailSha256 === undefined || typeof policyAdminEmailSha256 === 'string' && SHA256.test(policyAdminEmailSha256), 'owner_identity')
  check(onSelected === undefined || typeof onSelected === 'function', 'owner_identity')
  const request = async (path, body, detail) => {
    try { return await json(path, body) }
    catch (error) { throw new TeamWorkspaceError(detail, { cause: error }) }
  }
  if (policyAdminEmailSha256 === undefined) return selectTemporaryTeam({ ownerId, request, onSelected, now })
  const initial = await request('/mikka/api/workspace', undefined, 'workspace_read')
  check(initial?.currentUserId === ownerId && Array.isArray(initial.choices), 'owner_identity')
  const teams = initial.choices.filter(choice => choice?.kind === 'team')
  check(teams.length > 0, 'team_missing')
  check(teams.length <= 32 && teams.every(choice => canonicalUuid(choice.id) &&
    initial.choices.filter(item => item?.id === choice.id).length === 1), 'team_identity')
  const teamIds = teams.map(choice => choice.id).sort()
  const matches = []
  for (const { id } of teams) {
    const candidate = await request('/mikka/api/workspace?workspace=' + id, undefined, 'candidate_read')
    check(candidate?.currentUserId === ownerId && candidate.workspace?.id === id &&
      candidate.workspace.kind === 'team' && ['member', 'admin'].includes(candidate.role), 'candidate_identity')
    const admins = policyAdmins(candidate, ownerId, 'candidate_identity', policyAdminEmailSha256)
    for (const admin of admins) matches.push({ workspaceId: id, adminId: admin.userId })
  }
  check(matches.length > 0, 'team_admin_missing')
  check(matches.length === 1, 'team_admin_ambiguous')
  const { workspaceId, adminId } = matches[0]
  const response = await request('/mikka/api/rpc', {
    version: DESKTOP_RPC_VERSION, action: 'workspace.switchWorkspace', args: [workspaceId],
  }, 'switch_request')
  check(response?.version === DESKTOP_RPC_VERSION && response.ok === true, 'switch_response')
  let switched
  try { switched = decode(response.result) }
  catch (error) { throw new TeamWorkspaceError('switch_response', { cause: error }) }
  check(switched?.ok === true && switched.data?.workspaceId === workspaceId, 'switch_response')
  const selected = await request('/mikka/api/workspace', undefined, 'workspace_read')
  check(selected?.currentUserId === ownerId && selected.workspace?.id === workspaceId &&
    selected.workspace.kind === 'team' && ['member', 'admin'].includes(selected.role) &&
    Array.isArray(selected.choices) &&
    JSON.stringify(selected.choices.filter(choice => choice?.kind === 'team').map(choice => choice.id).sort()) === JSON.stringify(teamIds),
  'workspace_changed')
  const selectedAdmins = policyAdmins(selected, ownerId, 'workspace_changed', policyAdminEmailSha256)
  check(selectedAdmins.length === 1 && selectedAdmins[0].userId === adminId, 'workspace_changed')
  const session = await request('/mikka/api/auth/get-session', undefined, 'session_read')
  check(session?.user?.id === ownerId, 'session_changed')
  // These private references are for in-memory authorization comparisons only;
  // the public evidence below remains unchanged and contains no account IDs.
  await onSelected?.({ workspaceId, adminId })
  return {
    teamWorkspaceConfirmed: true,
    teamWorkspaceHash: createHash('sha256').update('team-workspace\0' + workspaceId).digest('hex'),
    teamSelectionBasis: 'unique-active-admin-identity-match',
    teamOwnerAttribution: 'configured-fixture-admin-digest',
    teamAdminMembershipVerified: true,
  }
}

/** A temporary team older than this is left over from a run that stopped early. */
export const TEMPORARY_TEAM_TTL_MS = 2 * 60 * 60 * 1000
const created = new Map()

/** Name and slug of a run's temporary team. The name carries its creation minute
 * so a later run can tell a leftover from a team another run is still using. */
export function temporaryTeamIdentity(now = Date.now, tag = randomBytes(6).toString('hex')) {
  const stamp = new Date(now()).toISOString().replace(/[-:]/g, '').slice(0, 13) + 'Z'
  return { name: `Smoke run ${stamp} ${tag}`, slug: `smoke-run-${stamp.slice(0, 13).toLowerCase()}-${tag}` }
}

export function isStaleTemporaryTeam(name, now = Date.now) {
  const match = typeof name === 'string' && TEMPORARY_TEAM.exec(name)
  if (!match) return false
  const [, stamp] = match
  const at = Date.parse(`${stamp.slice(0, 4)}-${stamp.slice(4, 6)}-${stamp.slice(6, 8)}T${stamp.slice(9, 11)}:${stamp.slice(11, 13)}:00Z`)
  return Number.isFinite(at) && now() - at > TEMPORARY_TEAM_TTL_MS
}

async function rpc(request, action, args, detail) {
  const response = await request('/mikka/api/rpc', { version: DESKTOP_RPC_VERSION, action, args }, detail)
  check(response?.version === DESKTOP_RPC_VERSION && response.ok === true, detail)
  let value
  try { value = decode(response.result) }
  catch (error) { throw new TeamWorkspaceError(detail, { cause: error }) }
  check(value?.ok === true, detail)
  return value.data
}

/** This account's leftover temporary teams from runs that stopped early: only teams
 * the account sees, named by temporaryTeamIdentity, and older than the TTL. */
export function staleTemporaryTeams(choices, now = Date.now) {
  return (Array.isArray(choices) ? choices : []).filter(choice =>
    choice?.kind === 'team' && canonicalUuid(choice.id) && isStaleTemporaryTeam(choice.name, now))
}

/** Best effort: a leftover that cannot be deleted now never fails this run. */
async function sweepTemporaryTeams(request, choices, now) {
  for (const choice of staleTemporaryTeams(choices, now))
    await rpc(request, 'workspace-settings.deleteWorkspace', [choice.id, choice.name], 'temporary_team_cleanup').catch(() => {})
}

async function selectTemporaryTeam({ ownerId, request, onSelected, now }) {
  const initial = await request('/mikka/api/workspace', undefined, 'workspace_read')
  check(initial?.currentUserId === ownerId && Array.isArray(initial.choices) && canonicalUuid(initial.workspace?.id), 'owner_identity')
  await sweepTemporaryTeams(request, initial.choices, now)
  const { name, slug } = temporaryTeamIdentity(now)
  const made = await rpc(request, 'workspace.createWorkspace', [{ name, slug }], 'temporary_team_create')
  check(canonicalUuid(made?.workspaceId), 'temporary_team_create')
  const workspaceId = made.workspaceId
  created.set(workspaceId, { name, returnTo: initial.workspace.id })
  try {
    const switched = await rpc(request, 'workspace.switchWorkspace', [workspaceId], 'switch_response')
    check(switched?.workspaceId === workspaceId, 'switch_response')
    const selected = await request('/mikka/api/workspace', undefined, 'workspace_read')
    check(selected?.currentUserId === ownerId && selected.workspace?.id === workspaceId &&
      selected.workspace.kind === 'team' && selected.role === 'admin', 'workspace_changed')
    const session = await request('/mikka/api/auth/get-session', undefined, 'session_read')
    check(session?.user?.id === ownerId, 'session_changed')
  } catch (error) {
    await releaseTemporaryTeam((path, body) => request(path, body, 'temporary_team_cleanup'), workspaceId).catch(() => {})
    throw error
  }
  // The account administers its own team; there is no second person.
  await onSelected?.({ workspaceId, adminId: ownerId })
  return {
    teamWorkspaceConfirmed: true,
    teamWorkspaceHash: createHash('sha256').update('team-workspace\0' + workspaceId).digest('hex'),
    teamSelectionBasis: 'temporary-team-for-this-run',
    teamOwnerAttribution: 'acceptance-account-own-team',
    teamAdminMembershipVerified: true,
  }
}

/** Deletes a team this process made for its run through the normal delete action, after
 * returning to the workspace the account started in. Any other workspace ID is ignored.
 * `call` is the same request function selectTeamWorkspace was given (`json`). */
export async function releaseTemporaryTeam(call, workspaceId) {
  const team = created.get(workspaceId)
  if (!team) return false
  const request = async (path, body, detail) => {
    try { return await call(path, body) }
    catch (error) { throw new TeamWorkspaceError(detail, { cause: error }) }
  }
  await rpc(request, 'workspace.switchWorkspace', [team.returnTo], 'temporary_team_cleanup').catch(() => {})
  await rpc(request, 'workspace-settings.deleteWorkspace', [workspaceId, team.name], 'temporary_team_cleanup')
  created.delete(workspaceId)
  return true
}
