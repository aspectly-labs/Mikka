import assert from 'node:assert/strict'
import test from 'node:test'
import {
  assertPersonalMcpNonShareable,
  buildCanonicalSkillEntry,
  McpContractError,
  projectUnifiedConnections,
  resolveCanonicalSkillsCatalog,
  resolveThreadMcpConnections,
  unifiedConnectionContractSchema,
  type PersonalConnectionContract,
  type WorkspaceConnectionContract,
} from './skills-and-mcp-contract'

const WS_A = '10000000-0000-4000-8000-000000000001'
const WS_B = '10000000-0000-4000-8000-000000000002'
const ENV_1 = '20000000-0000-4000-8000-000000000001'
const ENV_2 = '20000000-0000-4000-8000-000000000002'
const ALICE = 'user-alice'
const BOB = 'user-bob'

const ALICE_LINEAR: PersonalConnectionContract = {
  id: '30000000-0000-4000-8000-000000000001',
  kind: 'mcp',
  scope: 'personal',
  name: 'Linear',
  ownerId: ALICE,
  enabled: true,
  status: 'connected',
  workspaceId: null,
  environmentIds: [],
  shared: false,
  grantId: null,
}

const BOB_GITHUB: PersonalConnectionContract = {
  id: '30000000-0000-4000-8000-000000000002',
  kind: 'mcp',
  scope: 'personal',
  name: 'GitHub Personal',
  ownerId: BOB,
  enabled: true,
  status: 'connected',
  workspaceId: null,
  environmentIds: [],
  shared: false,
  grantId: null,
}

const WS_LINEAR_SHARED: WorkspaceConnectionContract = {
  id: '40000000-0000-4000-8000-000000000001',
  kind: 'mcp',
  scope: 'workspace',
  mode: 'shared',
  name: 'Linear',
  workspaceId: WS_A,
  environmentIds: [],
  enabled: true,
  status: 'connected',
  connectedUserIds: [],
}

const WS_SENTRY_ENV1: WorkspaceConnectionContract = {
  id: '40000000-0000-4000-8000-000000000002',
  kind: 'mcp',
  scope: 'workspace',
  mode: 'shared',
  name: 'Sentry',
  workspaceId: WS_A,
  environmentIds: [ENV_1],
  enabled: true,
  status: 'connected',
  connectedUserIds: [],
}

const WS_NOTION_MEMBER: WorkspaceConnectionContract = {
  id: '40000000-0000-4000-8000-000000000003',
  kind: 'mcp',
  scope: 'workspace',
  mode: 'member',
  name: 'Notion',
  workspaceId: WS_A,
  environmentIds: [],
  enabled: true,
  status: 'connected',
  connectedUserIds: [BOB],
}

test('canonical Skills catalog normalizes frontmatter and deduplicates with environment > personal > workspace > builtin precedence', () => {
  const builtin = buildCanonicalSkillEntry({
    id: 'skill-builtin',
    slug: 'code-review',
    body: '---\nname: Builtin Review\ndescription: Default review skill\n---\nBody',
    scope: 'builtin',
    enabled: true,
    workspaceId: null,
    environmentId: null,
    ownerId: null,
  })
  const workspace = buildCanonicalSkillEntry({
    id: 'skill-ws',
    slug: 'code-review',
    body: '---\nname: Workspace Review\n---\nWorkspace standards paragraph.',
    scope: 'workspace',
    enabled: true,
    workspaceId: WS_A,
    environmentId: null,
    ownerId: null,
  })
  const personalAlice = buildCanonicalSkillEntry({
    id: 'skill-alice',
    slug: 'code-review',
    body: '---\nname: Alice Review\ndescription: Alice private review\n---\nBody',
    scope: 'personal',
    enabled: true,
    workspaceId: WS_A,
    environmentId: null,
    ownerId: ALICE,
  })
  const env1Skill = buildCanonicalSkillEntry({
    id: 'skill-env1',
    slug: 'deploy-check',
    body: '---\nname: Env1 Deploy\ndescription: Checks env1\n---\nBody',
    scope: 'environment',
    enabled: true,
    workspaceId: WS_A,
    environmentId: ENV_1,
    ownerId: null,
  })
  const foreignPersonal = buildCanonicalSkillEntry({
    id: 'skill-bob',
    slug: 'bob-secret-skill',
    body: '---\nname: Bob Private\n---\nPrivate.',
    scope: 'personal',
    enabled: true,
    workspaceId: WS_A,
    environmentId: null,
    ownerId: BOB,
  })

  const aliceInEnv1 = resolveCanonicalSkillsCatalog({
    entries: [builtin, workspace, personalAlice, env1Skill, foreignPersonal],
    ownerId: ALICE,
    workspaceId: WS_A,
    environmentId: ENV_1,
  })
  assert.deepEqual(
    aliceInEnv1.map(s => [s.slug, s.id, s.scope]),
    [
      ['code-review', 'skill-alice', 'personal'],
      ['deploy-check', 'skill-env1', 'environment'],
    ],
  )

  // In ENV_2, env1Skill is excluded and Bob's personal skill never leaks to Alice
  const aliceInEnv2 = resolveCanonicalSkillsCatalog({
    entries: [builtin, workspace, env1Skill, foreignPersonal],
    ownerId: ALICE,
    workspaceId: WS_A,
    environmentId: ENV_2,
  })
  assert.deepEqual(aliceInEnv2.map(s => [s.slug, s.id]), [['code-review', 'skill-ws']])
})

test('personal MCP non-shareable gate rejects workspace sharing, legacy grants, owner mismatch, and second approval fields', () => {
  assert.doesNotThrow(() => assertPersonalMcpNonShareable(ALICE_LINEAR, ALICE))

  assert.throws(
    () => assertPersonalMcpNonShareable({ ...ALICE_LINEAR, shared: true }),
    (err: unknown) => err instanceof McpContractError && err.code === 'personal_mcp_not_shareable',
  )
  assert.throws(
    () => assertPersonalMcpNonShareable({ ...ALICE_LINEAR, shareToWorkspace: true }),
    (err: unknown) => err instanceof McpContractError && err.code === 'personal_mcp_not_shareable',
  )
  assert.throws(
    () => assertPersonalMcpNonShareable({ ...ALICE_LINEAR, grantId: '50000000-0000-4000-8000-000000000001' }),
    (err: unknown) => err instanceof McpContractError && err.code === 'personal_mcp_grant_forbidden',
  )
  assert.throws(
    () => assertPersonalMcpNonShareable(ALICE_LINEAR, BOB),
    (err: unknown) => err instanceof McpContractError && err.code === 'personal_mcp_owner_mismatch',
  )
  assert.throws(
    () => assertPersonalMcpNonShareable({ ...ALICE_LINEAR, approvalPolicy: 'ask' }),
    (err: unknown) => err instanceof McpContractError && err.code === 'second_approval_forbidden',
  )
  // Strict Zod schema rejects unknown second-approval fields on workspace connections too
  assert.equal(
    unifiedConnectionContractSchema.safeParse({ ...WS_LINEAR_SHARED, permissionMode: 'ask' }).success,
    false,
  )
})

test('unified connection view groups into workspace_shared, workspace_member, and viewer-only personal', () => {
  const foreignWs: WorkspaceConnectionContract = { ...WS_LINEAR_SHARED, id: '40000000-0000-4000-8000-000000000099', workspaceId: WS_B }
  const projected = projectUnifiedConnections({
    viewerId: ALICE,
    workspaceId: WS_A,
    personalConnections: [ALICE_LINEAR, BOB_GITHUB],
    workspaceConnections: [WS_LINEAR_SHARED, WS_SENTRY_ENV1, WS_NOTION_MEMBER, foreignWs],
  })
  assert.deepEqual(projected.workspace_shared.map(c => c.name), ['Linear', 'Sentry'])
  assert.deepEqual(projected.workspace_member.map(c => c.name), ['Notion'])
  assert.deepEqual(projected.personal.map(c => c.name), ['Linear'])
  assert.equal(projected.personal.every(c => c.ownerId === ALICE && c.shareable === false), true)
})

test('personal MCP cross-member & cross-thread isolation (ADR 2026-11-27-1700 & 1705)', () => {
  // 1. Thread started by Alice, messaged by Bob:
  //    - Uses Alice's personal Linear (overrides colliding workspace Linear)
  //    - Never includes Bob's personal GitHub
  //    - Includes workspace shared Sentry (matches ENV_1)
  //    - Excludes workspace member-mode Notion (Bob connected, Alice did NOT)
  const aliceThreadMessagedByBob = resolveThreadMcpConnections({
    threadStarterId: ALICE,
    messageSenderId: BOB,
    workspaceId: WS_A,
    environmentId: ENV_1,
    personalConnections: [ALICE_LINEAR, BOB_GITHUB],
    workspaceConnections: [WS_LINEAR_SHARED, WS_SENTRY_ENV1, WS_NOTION_MEMBER],
  })
  assert.deepEqual(
    aliceThreadMessagedByBob.map(c => [c.scope, c.name, c.id]),
    [
      ['personal', 'Linear', ALICE_LINEAR.id],
      ['workspace', 'Sentry', WS_SENTRY_ENV1.id],
    ],
  )

  // 2. Thread started by Bob in ENV_2:
  //    - Uses Bob's personal GitHub; NEVER receives Alice's personal Linear
  //    - Receives workspace shared Linear (no personal Linear collision for Bob)
  //    - Receives workspace member-mode Notion (Bob is connected)
  //    - Excludes ENV_1-scoped Sentry
  const bobThreadInEnv2 = resolveThreadMcpConnections({
    threadStarterId: BOB,
    messageSenderId: ALICE,
    workspaceId: WS_A,
    environmentId: ENV_2,
    personalConnections: [ALICE_LINEAR, BOB_GITHUB],
    workspaceConnections: [WS_LINEAR_SHARED, WS_SENTRY_ENV1, WS_NOTION_MEMBER],
  })
  assert.deepEqual(
    bobThreadInEnv2.map(c => [c.scope, c.name, c.id]),
    [
      ['personal', 'GitHub Personal', BOB_GITHUB.id],
      ['workspace', 'Linear', WS_LINEAR_SHARED.id],
      ['workspace', 'Notion', WS_NOTION_MEMBER.id],
    ],
  )

  // 3. Legacy forged/shared personal server is excluded fail-closed even for same owner
  const forgedShared = { ...ALICE_LINEAR, shared: true } as unknown as PersonalConnectionContract
  const forgedGrant = { ...ALICE_LINEAR, grantId: '50000000-0000-4000-8000-000000000001' } as unknown as PersonalConnectionContract
  const isolated = resolveThreadMcpConnections({
    threadStarterId: ALICE,
    messageSenderId: ALICE,
    workspaceId: WS_A,
    environmentId: ENV_1,
    personalConnections: [forgedShared, forgedGrant],
    workspaceConnections: [],
  })
  assert.deepEqual(isolated, [])
})
