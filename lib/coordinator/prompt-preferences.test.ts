import assert from 'node:assert/strict'
import { after, before, beforeEach, mock, test } from 'node:test'
import { PgDialect } from 'drizzle-orm/pg-core'
import { SQL } from 'drizzle-orm'
import { coordinatorSessions, userPreferences } from '../db/schema'
import { overrideDeploymentSwitch } from '../deployment-switches'
import { makeSnapshot } from '../agent-kit/definition'
import { DEFAULT_AGENT_DEFINITION } from '../agent-kit/builtin'
import { executionInstructions } from '../agent-kit/execution-instructions'
import { withCoordinatorPresentation } from './native-prompt'
import { instructionsWithPersonal, cachedContextLines, promptWithCachedContext } from './context'
import { SCHEDULE_INSTRUCTIONS } from '../schedules/instructions'
import { GitHubAccessError } from '../github/user-access-error'

const owner = 'synthetic-prompt-owner', peer = 'synthetic-prompt-peer'
const bot = '10000000-0000-4000-8000-000000000001'
const snapshot = makeSnapshot('10000000-0000-4000-8000-000000000002', 1, DEFAULT_AGENT_DEFINITION, 'Synthetic frozen host policy', { harness: 'ai_sdk', model: 'synthetic' })
const dialect = new PgDialect()
type ReadKind = 'session' | 'preferences'
type Preference = { memoryEnabled: boolean; personalInstructions: string }
const reads: { kind: ReadKind; selection: string[] }[] = []
let preferences: Record<string, Preference>, sessions: Record<string, { memory: string }>
function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>(done => { resolve = done })
  return { promise, resolve }
}
let gates: Partial<Record<ReadKind, ReturnType<typeof deferred>>> = {}, started: Record<string, ReturnType<typeof deferred>> = {}
let errors: Partial<Record<ReadKind, Error>> = {}
let profileText = ''
const profileReads: { owner: string; bot: string; enabled: boolean | undefined; nativeTurn: unknown }[] = []
const forbidden = () => { throw new Error('External, write and model effects are forbidden in prompt preference fixture') }
const database = {
  select(selection: Record<string, unknown>) {
    let table: unknown, condition: SQL
    return {
      from(value: unknown) { table = value; return this },
      where(value: SQL) { condition = value; return this },
      async limit(count: number) {
        assert.equal(count, 1)
        const kind = table === userPreferences ? 'preferences' : table === coordinatorSessions ? 'session' : undefined
        assert.ok(kind, 'only prompt inputs may be read')
        assert.ok(condition instanceof SQL, 'every read has an explicit SQL owner boundary')
        const query = dialect.sqlToQuery(condition)
        const who = query.params[0] as string
        assert.ok([owner, peer].includes(who), 'every read retains its requested owner')
        assert.match(query.sql, /"userId" = \$1/)
        assert.deepEqual(query.params, kind === 'preferences' ? [who] : [who, bot])
        if (kind === 'session') assert.match(query.sql, /"botId" = \$2/)
        reads.push({ kind, selection: Object.keys(selection) })
        started[kind]?.resolve()
        await gates[kind]?.promise
        if (errors[kind]) throw errors[kind]
        const row = kind === 'session' ? sessions[who] : preferences[who]
        return row ? [{ ...row }] : []
      },
    }
  },
}
const stub = (path: string, namedExports: Record<string, unknown>) => mock.module(new URL(path, import.meta.url).href, { namedExports })
stub('../db/index.ts', { db: database, pool: null, withDatabaseClient: forbidden, withDatabaseTransaction: forbidden })
stub('../attention/store.ts', {
  setAttentionEnabled: forbidden, recordDecision: forbidden, settleTurn: forbidden,
})
stub('../agent-runs.ts', { addRunMessage: forbidden, queueRun: forbidden, queueFactoryRun: forbidden, readRun: forbidden, requestRunStop: forbidden, visibleRuns: forbidden })
stub('../issue-visibility.ts', { issueVisibility: forbidden })
stub('../issue-access.ts', { issueForUser: forbidden, requireUser: forbidden })
stub('../task-identifier-server.ts', { taskIdentifiers: forbidden, taskPrefixInput: forbidden, issueView: forbidden, syncWorkspaceTaskPrefix: forbidden, taskIdentifierNamespaceInUse: forbidden })
stub('../artifacts/store.ts', { artifactSummaries: forbidden })
stub('./execution-context.ts', { executionContextParts: async () => ({ models: 'Synthetic allowed models', live: 'Synthetic current availability' }) })
stub('./github-context.ts', { githubPromptContext: async () => 'Synthetic authorized repositories' })
stub('../profile/memory.ts', { memoryForBotPrompt: async (who: string, botId: string, enabled?: boolean, nativeTurn?: unknown) => { profileReads.push({ owner: who, bot: botId, enabled, nativeTurn }); return profileText } })
stub('../personal-mailbox-config.ts', { personalMailboxEnabled: () => false })
stub('../search/index.ts', { webSearch: forbidden })
// The real prompt/tool graph imports session helpers; reading preferences must never authenticate.
const unexpectedAuth = () => { throw new Error('Unexpected authentication or OAuth effect in pure prompt fixture') }
stub('../auth.ts', { auth: new Proxy({}, { get: unexpectedAuth }), authBaseURL: 'https://auth-fixture.example.invalid' })
stub('../device-link.ts', { DEVICE_ONLINE_WINDOW_MS: 60000, WORKSPACE_ID: 'synthetic-unused', issueDeviceToken: unexpectedAuth })
stub('../composio.ts', { runComposioAction: forbidden })
stub('../github/user-access.ts', { readAuthorizedIssue: forbidden, githubRepositoryReadCredential: forbidden, GitHubAccessError })
stub('../pending-action-store.ts', { writeAccountAction: forbidden })
stub('../telegram/client.ts', { postTelegramText: forbidden })
stub('../../workflows/coordinator/tool-scope.ts', { assertNativeToolScope: forbidden })
stub('./workspace-instructions.ts', {
  readScopedPromptInstructionsForBot: async () => ({ workspaceInstructions: '', environmentId: null, environmentInstructions: '', botInstructions: '' }),
})
mock.module('@/lib/server-runtime/server', { namedExports: { RouteResponse: Response, after: () => {} } })

let composer: typeof import('./product-instructions'), context: typeof import('./prompt-context'), personal: typeof import('./personal-instructions')
before(async () => {
  overrideDeploymentSwitch('factoryRouting', false)
  ;[composer, context, personal] = await Promise.all([import('./product-instructions'), import('./prompt-context'), import('./personal-instructions')])
})
after(() => overrideDeploymentSwitch('factoryRouting', undefined))
beforeEach(() => {
  reads.length = 0; gates = {}; errors = {}; started = {}
  profileReads.length = 0; profileText = ''
  preferences = {
    [owner]: { memoryEnabled: true, personalInstructions: 'Synthetic personal instruction' },
    [peer]: { memoryEnabled: false, personalInstructions: 'Synthetic peer instruction' },
  }
  sessions = {
    [owner]: { memory: 'Synthetic saved memory' },
    [peer]: { memory: 'Synthetic peer memory' },
  }
})

test('actual hosted preparation reads prompt preferences once without attention or a second instruction query', async () => {
  const prompt = await composer.composeEveInstructions(owner, bot, snapshot)
  assert.deepEqual(reads.filter(row => row.kind === 'preferences').map(row => row.selection), [['memoryEnabled', 'personalInstructions']])
  assert.equal(prompt, promptWithCachedContext(instructionsWithPersonal(withCoordinatorPresentation(executionInstructions(snapshot)), preferences[owner].personalInstructions), cachedContextLines('Synthetic authorized repositories', 'Synthetic allowed models'), sessions[owner].memory, '\n' + SCHEDULE_INSTRUCTIONS + '\nSynthetic current availability').instructions)
  assert.equal(reads.length, 2, 'memory and one shared preference query; no history read')
  assert.deepEqual(reads.filter(row => row.kind === 'session').map(row => row.selection), [['memory']])
})

test('approved facts use the native turn and one preference snapshot; disabled memory records no use', async () => {
  profileText = 'Synthetic approved profile fact'
  const nativeTurn = { sessionId: 'wrun_actual', turnId: 'turn_1' }
  const first = await composer.composeEveInstructions(owner, bot, snapshot, nativeTurn)
  assert.match(first, /Synthetic approved profile fact/)
  assert.match(first, /Synthetic saved memory/)
  assert.deepEqual(profileReads, [{ owner, bot, enabled: true, nativeTurn }])
  preferences[owner].memoryEnabled = false
  const second = await composer.composeEveInstructions(owner, bot, snapshot, nativeTurn)
  assert.doesNotMatch(second, /Synthetic approved profile fact|Synthetic saved memory/)
  assert.equal(profileReads.length, 1, 'disabled memory never queries or records facts')
  assert.equal(reads.filter(row => row.kind === 'preferences').length, 2)
})

test('next hosted prompt uses fresh changed and cleared values without changing stored memory', async () => {
  const first = await composer.composeEveInstructions(owner, bot, snapshot)
  preferences[owner] = { memoryEnabled: false, personalInstructions: '' }
  const second = await composer.composeEveInstructions(owner, bot, snapshot)
  assert.match(first, /Synthetic personal instruction/)
  assert.match(first, /Synthetic saved memory/)
  assert.doesNotMatch(second, /Synthetic personal instruction|Synthetic saved memory/)
  assert.equal(sessions[owner].memory, 'Synthetic saved memory')
  assert.equal(reads.filter(row => row.kind === 'preferences').length, 2)
  assert.equal(reads.filter(row => row.kind === 'session').length, 2)
})

test('prompt reader keeps missing-row defaults and scopes memory and personal instructions to the owner', async () => {
  delete preferences[owner]
  const result = await context.loadProductPromptContext(owner, bot)
  assert.equal(result.memory, 'Synthetic saved memory'); assert.equal(result.personalInstructions, ''); assert.equal(result.memoryEnabled, true)
  assert.deepEqual(Object.keys(result).sort(), ['memory', 'memoryEnabled', 'personalInstructions'])
  const other = await context.loadProductPromptContext(peer, bot)
  assert.equal(other.memory, ''); assert.equal(other.personalInstructions, 'Synthetic peer instruction'); assert.equal(other.memoryEnabled, false)
  assert.doesNotMatch(JSON.stringify(other), /synthetic-prompt-owner|Synthetic saved memory/)
})

test('personal instructions use the supplied preference snapshot without a second read', async () => {
  const plugins = { servers: [], skills: [] }
  const text = preferences[owner].personalInstructions
  preferences[owner].personalInstructions = ''
  const prompt = await personal.withPersonalInstructionText(owner, 'Synthetic rules', text, plugins)
  assert.equal(prompt, instructionsWithPersonal('Synthetic rules', text))
  assert.equal(await personal.withPersonalInstructionText(owner, 'Synthetic rules', '', plugins), 'Synthetic rules')
  assert.equal(reads.length, 0)
})

test('product preference and memory reads overlap without reading history', async () => {
  gates = { session: deferred(), preferences: deferred() }
  started = { session: deferred(), preferences: deferred() }
  const pending = context.loadProductPromptContext(owner, bot)
  try {
    await Promise.all([started.session.promise, started.preferences.promise])
    assert.equal(reads.length, 2)
  } finally { gates.session!.resolve(); gates.preferences!.resolve(); await pending }
})

for (const failure of ['session', 'preferences', 'both'] as const) {
  test(`product input ${failure} failure retains the original cause`, async () => {
    const memoryError = new Error('Synthetic memory refusal'), preferenceError = new Error('Synthetic preference refusal')
    if (failure === 'session' || failure === 'both') errors.session = memoryError
    if (failure === 'preferences' || failure === 'both') errors.preferences = preferenceError
    await assert.rejects(context.loadProductPromptContext(owner, bot), error => error === (failure === 'preferences' ? preferenceError : memoryError))
    assert.equal(reads.filter(row => row.kind === 'preferences').length, 1)
    assert.equal(reads.filter(row => row.kind === 'session').length, 1)
  })
}
