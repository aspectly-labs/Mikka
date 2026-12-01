import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { isSmokeAccountEmail } from '../../lib/smoke-account.ts'
import { createSessionClient } from '../acceptance/cloud-startup.mjs'
import { selectTeamWorkspace, staleTemporaryTeams, temporaryTeamIdentity } from '../acceptance/team-workspace.mjs'

const features = new Set(['coordinator', 'credentialVault', 'approvedWrites', 'cloudComputer'])
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** A smoke step that fails with a fixed code; the cause (a provider or API message) is never reported. */
async function step(code, work) {
  try { return await work() } catch (error) { throw new Error(code, { cause: error }) }
}

/**
 * The smoke's own team for this run, made through the normal API as the smoke account
 * (its admin), selected with the same cookie, and deleted again by removeTemporaryTeam.
 * Nothing on the deploy path depends on a person's account or team, or on data any
 * cleanup can remove (2026-12-01: a database cleanup removed the shared team's admin
 * and every production deploy failed).
 */
async function temporaryTeam(client, ownerId) {
  const initial = await step('smoke_workspace_invalid', () => client.json('/api/workspace'))
  if (initial?.currentUserId !== ownerId || !UUID.test(initial.workspace?.id ?? '')) throw new Error('smoke_workspace_invalid')
  // Leftover teams of runs (this check or another acceptance run) that stopped before
  // deleting theirs. Best effort: a leftover never fails the deploy smoke.
  for (const stale of staleTemporaryTeams(initial.choices))
    await client.rpc('workspace-settings.deleteWorkspace', [stale.id, stale.name]).catch(() => {})
  const { name, slug } = temporaryTeamIdentity()
  const created = await step('smoke_team_create_failed', () => client.rpc('workspace.createWorkspace', [{ name, slug }]))
  if (!UUID.test(created?.workspaceId ?? '')) throw new Error('smoke_team_create_failed')
  const team = { temporary: true, workspaceId: created.workspaceId, name, returnTo: initial.workspace.id, deleted: false }
  try {
    const switched = await step('smoke_team_select_failed', () => client.rpc('workspace.switchWorkspace', [team.workspaceId]))
    const current = await step('smoke_team_select_failed', () => client.json('/api/workspace'))
    if (switched?.workspaceId !== team.workspaceId || current?.currentUserId !== ownerId || current.workspace?.id !== team.workspaceId
      || current.workspace.kind !== 'team' || current.role !== 'admin') throw new Error('smoke_team_select_failed')
  } catch (error) {
    await removeTemporaryTeam(client, team).catch(() => {})
    throw error
  }
  return team
}

/** Deletes this run's team through the normal delete-team action, then returns to the account's own workspace. */
async function removeTemporaryTeam(client, team) {
  await step('smoke_team_cleanup_failed', () => client.rpc('workspace-settings.deleteWorkspace', [team.workspaceId, team.name]))
  team.deleted = true
  await step('smoke_team_cleanup_failed', () => client.rpc('workspace.switchWorkspace', [team.returnTo]))
}

/** Normal sign-in and team-cookie selection, then capability reads only.
 * Cookies and response bodies stay in memory; no bot, model or VM is created. */
export async function runSmoke({ env = process.env, fetchImpl = fetch } = {}) {
  const { SMOKE_OWNER_EMAIL: email, SMOKE_OWNER_PASSWORD: password } = env
  if (!isSmokeAccountEmail(email) || !password) throw new Error('smoke_account_required')
  const target = new URL(env.SMOKE_BASE_URL ?? 'https://app.aspectlylabs.com')
  if (target.protocol !== 'https:' && !(target.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(target.hostname))) throw new Error('smoke_origin_invalid')
  if (target.username || target.password || target.search || target.hash || !['/', '/mikka', '/mikka/'].includes(target.pathname)) throw new Error('smoke_origin_invalid')
  // Staging verifies in its fixture team, named by its admin's digest. Without one the smoke makes its own team.
  const policyAdminEmailSha256 = env.SMOKE_POLICY_ADMIN_EMAIL_SHA256 || undefined
  if (policyAdminEmailSha256 !== undefined && !/^[a-f0-9]{64}$/.test(policyAdminEmailSha256)) throw new Error('smoke_policy_admin_invalid')
  const expected = new Set((env.SMOKE_EXPECT_ON ?? '').split(',').map(value => value.trim()).filter(Boolean))
  if ([...expected].some(feature => !features.has(feature))) throw new Error('smoke_feature_invalid')
  const results = []
  const client = createSessionClient(target.origin, fetchImpl)
  async function request(path, init = {}) {
    try {
      return await client.request(path, init)
    } catch { throw new Error('smoke_request_failed') }
  }
  async function probe(feature, path, valid) {
    const response = await request(path)
    const body = await response.json().catch(() => null)
    results.push({ feature, status: response.status, on: response.status === 200 && valid(body) })
    return body
  }
  const login = await request('/api/auth/sign-in/email', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email, password }),
  })
  if (login.status !== 200) throw new Error('smoke_sign_in_failed')
  if (!login.headers.getSetCookie().length) throw new Error('smoke_session_cookie_missing')
  const session = await request('/api/auth/get-session')
  const identity = await session.json().catch(() => null)
  if (session.status !== 200 || identity?.user?.email?.toLowerCase() !== email.toLowerCase()) throw new Error('smoke_session_invalid')
  const shell = await request('/en')
  if (shell.status !== 200 || !shell.headers.get('content-type')?.includes('text/html')) throw new Error('smoke_shell_failed')
  // Consume without retaining rendered account data in the report.
  await shell.arrayBuffer()
  await probe('coordinator', '/api/coordinator/runtime', body => Boolean(body?.runtime?.harness))
  await probe('credentialVault', '/api/credentials', body => Array.isArray(body?.logins))
  await probe('approvedWrites', '/api/approved-writes', body => body?.enabled === true)
  let workspaceId, team
  if (policyAdminEmailSha256 === undefined) {
    team = await temporaryTeam(client, identity.user.id)
    workspaceId = team.workspaceId
  } else {
    team = await selectTeamWorkspace({ ownerId: identity.user.id, policyAdminEmailSha256,
      onSelected: selection => { workspaceId = selection.workspaceId },
      json: (path, body) => client.json(path.slice('/mikka'.length), body ? {
        method: 'POST', headers: { 'content-type': 'application/json', 'x-mikka-rpc': '1' }, body: JSON.stringify(body),
      } : undefined) })
  }
  let failure
  try {
    const bots = await client.rpc('bots.pollBots', [])
    const coordinators = Array.isArray(bots?.items) ? bots.items.filter(item => item.coordinator === true) : []
    const bot = coordinators.length === 1 ? coordinators[0] : null
    if (bots?.live?.ownerId !== identity.user.id || bots.live.workspaceId !== workspaceId
      || !bot || !/^[0-9a-f-]{36}$/i.test(bot.id)) throw new Error('smoke_coordinator_missing')
    // Unlike /computer, this endpoint never contacts or boots an E2B machine.
    await probe('cloudComputer', `/api/bots/${bot.id}/computer/runtimes`, body => Array.isArray(body?.runtimes))
  } catch (error) { failure = error }
  // The run's own team goes whether the checks passed or not; a team that could not be deleted fails the smoke.
  if (team.temporary) {
    try { await removeTemporaryTeam(client, team) } catch (error) { failure ??= error }
  }
  if (failure) throw failure
  const healthy = results.every(result => result.on || (result.feature !== 'coordinator' && !expected.has(result.feature)))
  return { status: healthy ? 'pass' : 'fail', results,
    team: team.temporary ? { temporary: true, workspaceId: team.workspaceId, deleted: team.deleted } : team }
}

export function markdown(report) {
  return ['## Production API smoke', '', `Result: ${report.status}`, '', '| Feature | On | HTTP |', '| --- | --- | --- |',
    ...report.results.map(result => `| ${result.feature} | ${result.on ? 'yes' : 'no'} | ${result.status} |`), ''].join('\n')
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let report
  try { report = await runSmoke() }
  catch (error) {
    const code = error instanceof Error && /^smoke_[a-z_]+$/.test(error.message) ? error.message : 'smoke_failed'
    report = { status: 'fail', error: code, results: [] }
  }
  mkdirSync('production-smoke-report', { recursive: true })
  writeFileSync('production-smoke-report/results.json', `${JSON.stringify(report, null, 2)}\n`)
  const summary = `${markdown(report)}${report.error ? `\nError: ${report.error}\n` : ''}`
  writeFileSync('production-smoke-report/summary.md', summary)
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary)
  console.log(summary)
  if (report.status !== 'pass') process.exitCode = 1
}
