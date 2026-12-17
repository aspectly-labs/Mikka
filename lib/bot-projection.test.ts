// Bot Captain-only semantics and read-only projections (ADR 2026-12-06-1325, #4072, #4073).
import '../tests/support/server-only.mjs'
import assert from 'node:assert/strict'
import test from 'node:test'
import { ActionFailureError } from '@/lib/action-error'
import {
  assertCaptainOnlyBotInput,
  projectBotDispatchEnvironment,
  projectOwnedBotSettings,
  projectOwnerBotRow,
  projectWorkspaceBotRow,
} from '@/lib/bot-projection'

const ENV_A = '6f1d1e7a-1111-4a6b-9c2d-000000000010'
const BOT_ID = '6f1d1e7a-1111-4a6b-9c2d-000000000020'
const WS_ID = '6f1d1e7a-1111-4a6b-9c2d-000000000030'

test('projectOwnerBotRow enforces Coordinator environmentId=null, private visibility, and Captain-only shape', () => {
  const coordinatorRow = {
    id: BOT_ID,
    name: 'Coordinator',
    color: 'encre',
    shape: 'clover',
    coordinator: true,
    environmentId: ENV_A,
    visibility: 'shared',
    promote: true,
    role: 'coordinator',
  }
  const projectedCoordinator = projectOwnerBotRow(coordinatorRow)
  assert.deepEqual(projectedCoordinator, {
    id: BOT_ID,
    name: 'Coordinator',
    color: 'encre',
    shape: 'clover',
    coordinator: true,
    environmentId: null,
    visibility: 'private',
  })
  assert.equal('promote' in projectedCoordinator, false)
  assert.equal('role' in projectedCoordinator, false)

  const standardRow = {
    id: '6f1d1e7a-1111-4a6b-9c2d-000000000021',
    name: 'Release Bot',
    color: 'look:c=blue',
    shape: 'droid',
    coordinator: false,
    environmentId: ENV_A,
    visibility: 'shared',
    demote: false,
    botRole: 'captain',
  }
  const projectedStandard = projectOwnerBotRow(standardRow)
  assert.deepEqual(projectedStandard, {
    id: standardRow.id,
    name: 'Release Bot',
    color: 'look:c=blue',
    shape: 'droid',
    coordinator: false,
    environmentId: ENV_A,
    visibility: 'shared',
  })
  assert.equal('demote' in projectedStandard, false)
  assert.equal('botRole' in projectedStandard, false)
})

test('projectOwnedBotSettings clears legacy Coordinator environmentId while preserving standard Bot 1:1 binding', () => {
  const coordinatorSettings = projectOwnedBotSettings({
    alias: 'coord',
    environmentId: ENV_A,
    crewTarget: { kind: 'cloud' },
    defaultAgent: 'codex',
    defaultProfileId: null,
    runsOn: { kind: 'cloud' },
    instructions: 'Triage workspace questions',
    effort: 'medium',
    coordinator: true,
  })
  assert.equal(coordinatorSettings.environmentId, null)
  assert.equal(coordinatorSettings.alias, 'coord')
  assert.equal(coordinatorSettings.instructions, 'Triage workspace questions')
  assert.equal('coordinator' in coordinatorSettings, false)

  const standardSettings = projectOwnedBotSettings({
    alias: 'api',
    environmentId: ENV_A,
    crewTarget: null,
    defaultAgent: 'claude_code',
    defaultProfileId: null,
    runsOn: null,
    effort: 'high',
    coordinator: false,
  })
  assert.equal(standardSettings.environmentId, ENV_A)
  assert.equal(standardSettings.effort, 'high')
  assert.equal('instructions' in standardSettings, false)
  assert.equal('coordinator' in standardSettings, false)
})

test('projectBotDispatchEnvironment strips Environment and legacy repository for Coordinator only', () => {
  assert.deepEqual(
    projectBotDispatchEnvironment({ coordinator: true, environmentId: ENV_A, repository: 'acme/legacy' }),
    { environmentId: null, repository: null },
  )
  assert.deepEqual(
    projectBotDispatchEnvironment({ coordinator: false, environmentId: ENV_A, repository: 'acme/legacy' }),
    { environmentId: ENV_A, repository: 'acme/legacy' },
  )
})

test('projectWorkspaceBotRow enforces Coordinator repository=null and standard Bot Environment precedence', () => {
  const coordinator = projectWorkspaceBotRow({
    id: BOT_ID,
    name: 'Coordinator',
    color: 'encre',
    shape: 'clover',
    ownerId: 'owner-1',
    ownerName: 'Alex',
    model: 'mikka',
    coordinator: true,
    environmentId: ENV_A,
    hasLiveEnvironment: true,
    environmentRepository: 'v2/github.com/acme/web',
    legacyRepository: 'acme/legacy',
    runningThreads: 2,
  })
  assert.deepEqual(coordinator, {
    id: BOT_ID,
    name: 'Coordinator',
    color: 'encre',
    shape: 'clover',
    ownerId: 'owner-1',
    ownerName: 'Alex',
    model: 'mikka',
    repository: null,
    status: 'running',
    runningThreads: 2,
  })
  assert.equal('coordinator' in coordinator, false)
  assert.equal('environmentId' in coordinator, false)

  const liveStandard = projectWorkspaceBotRow({
    id: '6f1d1e7a-1111-4a6b-9c2d-000000000022',
    name: 'API Bot',
    color: 'encre',
    shape: 'droid',
    ownerId: 'owner-1',
    ownerName: 'Alex',
    model: 'codex',
    coordinator: false,
    environmentId: ENV_A,
    hasLiveEnvironment: true,
    environmentRepository: 'v2/github.com/acme/api',
    legacyRepository: 'acme/legacy',
    runningThreads: 0,
  })
  assert.equal(liveStandard.repository, 'v2/github.com/acme/api')
  assert.equal(liveStandard.status, 'idle')

  const archivedEnvStandard = projectWorkspaceBotRow({
    id: '6f1d1e7a-1111-4a6b-9c2d-000000000023',
    name: 'Legacy Bot',
    color: 'encre',
    shape: 'droid',
    ownerId: null,
    ownerName: 'Ignored',
    model: null,
    coordinator: false,
    environmentId: ENV_A,
    hasLiveEnvironment: false,
    environmentRepository: null,
    legacyRepository: 'acme/legacy',
    runningThreads: -3,
  })
  assert.equal(archivedEnvStandard.repository, 'acme/legacy')
  assert.equal(archivedEnvStandard.ownerName, null)
  assert.equal(archivedEnvStandard.runningThreads, 0)
  assert.equal(archivedEnvStandard.status, 'idle')
})

test('assertCaptainOnlyBotInput refuses legacy Promote/Demote and role-tier keys with preserved cause', () => {
  for (const field of ['promote', 'demote', 'promoted', 'demoted', 'role', 'botRole', 'captainRole', 'isCaptain']) {
    assert.throws(
      () => assertCaptainOnlyBotInput({ [field]: true }),
      (error: unknown) => {
        if (!(error instanceof ActionFailureError)) return false
        const cause = error.cause as { code?: string; field?: string } | undefined
        return error.code === 'validationGeneric' && cause?.code === 'bot_captain_only_field_forbidden' && cause?.field === field
      },
      `expected Captain-only guard to reject ${field}`,
    )
  }
  assert.doesNotThrow(() => assertCaptainOnlyBotInput({ alias: 'release', environmentId: ENV_A, defaultAgent: 'codex' }))
})

test('production wiring: parseBotSettings, readOwnedBotSettings, and botRepository enforce Captain-only & Coordinator null invariants', async () => {
  const { parseBotSettings, readOwnedBotSettings } = await import('@/lib/bot-settings-store')
  const { botRepository } = await import('@/lib/bot-environment')

  assert.throws(
    () => parseBotSettings({ promote: true } as unknown as Parameters<typeof parseBotSettings>[0]),
    (error: unknown) => error instanceof ActionFailureError
      && error.code === 'validationGeneric'
      && (error.cause as { code?: string; field?: string } | undefined)?.code === 'bot_captain_only_field_forbidden',
  )
  assert.throws(
    () => parseBotSettings({ demote: true } as unknown as Parameters<typeof parseBotSettings>[0]),
    (error: unknown) => error instanceof ActionFailureError
      && error.code === 'validationGeneric'
      && (error.cause as { code?: string; field?: string } | undefined)?.field === 'demote',
  )

  const makeMockQuery = (isCoordinator: boolean, alias: string | null, effort: 'high' | null) => ({
    query: async (sqlText: string) => {
      if (sqlText.includes('coordinator_bots')) return { rows: isCoordinator ? [{ '?column?': 1 }] : [], rowCount: isCoordinator ? 1 : 0 }
      return {
        rows: [{
          alias,
          environmentId: ENV_A,
          crewTarget: null,
          defaultAgent: isCoordinator ? null : 'codex',
          defaultProfileId: null,
          runsOn: null,
          instructions: isCoordinator ? '' : 'Own web',
          effort,
        }],
        rowCount: 1,
      }
    },
  }) as unknown as Parameters<typeof readOwnedBotSettings>[0]

  const readCoordinator = await readOwnedBotSettings(makeMockQuery(true, null, null), { ownerId: 'owner-1', workspaceId: WS_ID }, BOT_ID)
  assert.equal(readCoordinator?.environmentId, null, 'readOwnedBotSettings must project Coordinator environmentId as null')

  const readStandard = await readOwnedBotSettings(makeMockQuery(false, 'web', 'high'), { ownerId: 'owner-1', workspaceId: WS_ID }, BOT_ID)
  assert.equal(readStandard?.environmentId, ENV_A)
  assert.equal(readStandard?.effort, 'high')

  // Coordinator short-circuits before any workspace_environments DB query.
  assert.equal(
    await botRepository({ workspaceId: WS_ID, environmentId: ENV_A, repository: 'acme/legacy', coordinator: true }),
    null,
  )
})
