import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { ActionFailureError } from '../action-error'
import { factoryThreadStart, foremanReply, referencedFilesSchema } from './foreman-input'
import { formatReferencedFilesContext } from './repo-file-mentions'
import {
  formatReferencedFilesManifest,
  mergeReferenceContext,
  parseRepoFileMentionQuery,
  pinnedThreadRepositories,
  RepoFileMentionError,
  validateReferencedFiles,
} from './repo-file-mentions-query'

const REPO_A = 'v2/github.com/aspectly-labs/mikka'
const REPO_B = 'v2/github.com/aspectly-labs/mikka-frontend'
const REPO_C = 'v2/github.com/aspectly-labs/other'

test('referencedFilesSchema enforces 1..5 unique visible workspace paths and canonical repository keys', () => {
  assert.equal(referencedFilesSchema.safeParse([]).success, false)
  assert.equal(referencedFilesSchema.safeParse([
    { repositoryKey: REPO_A, path: 'README.md' },
    { repositoryKey: REPO_A, path: 'README.md' },
  ]).success, false, 'duplicate (repositoryKey, path) must be rejected')
  assert.equal(referencedFilesSchema.safeParse(
    Array.from({ length: 6 }, (_, i) => ({ repositoryKey: REPO_A, path: `src/f${i}.ts` })),
  ).success, false, 'more than 5 referenced files must be rejected')

  for (const badPath of ['', '../etc/passwd', '/etc/passwd', '.env', '.env.local', '.git/config', 'keys/id_rsa', 'cert.pem', 'node_modules/a/index.js']) {
    assert.equal(
      referencedFilesSchema.safeParse([{ repositoryKey: REPO_A, path: badPath }]).success,
      false,
      `path "${badPath}" must be rejected`,
    )
  }

  assert.equal(
    referencedFilesSchema.safeParse([{ repositoryKey: 'not-a-canonical-key', path: 'README.md' }]).success,
    false,
  )

  const ok = referencedFilesSchema.safeParse([
    { repositoryKey: REPO_A.toUpperCase(), path: 'README.md' },
    { repositoryKey: REPO_B, path: 'packages/client/src/composer-api.ts' },
  ])
  assert.equal(ok.success, true)
  assert.equal(ok.data[0]?.repositoryKey, REPO_A)
})

test('factoryThreadStart allows referencedFiles and repositories on both work threads and surface=bot while keeping delivery/needsSpec restricted on bot', () => {
  const base = {
    expectedOwnerId: 'owner-1',
    expectedWorkspaceId: randomUUID(),
    requestId: randomUUID(),
    botId: randomUUID(),
    environmentId: randomUUID(),
    message: 'Inspect README',
    referencedFiles: [{ repositoryKey: REPO_A, path: 'README.md' }],
  }
  assert.equal(factoryThreadStart.safeParse(base).success, true)
  assert.equal(factoryThreadStart.safeParse({ ...base, surface: 'bot' }).success, true)
  assert.equal(factoryThreadStart.safeParse({ ...base, surface: 'bot', repositoryKeys: [REPO_A, REPO_B], repositoryKey: REPO_A, attachmentDraftId: randomUUID() }).success, true)
  assert.equal(factoryThreadStart.safeParse({ ...base, surface: 'bot', delivery: 'pull_request', repositoryKey: REPO_A }).success, false)
  assert.equal(factoryThreadStart.safeParse({ ...base, surface: 'bot', needsSpec: true, repositoryKey: REPO_A }).success, false)

  const reply = foremanReply.safeParse({
    expectedOwnerId: 'owner-1',
    expectedWorkspaceId: randomUUID(),
    requestId: randomUUID(),
    threadId: randomUUID(),
    expectedTurnId: randomUUID(),
    text: 'Check this file too',
    referencedFiles: [{ repositoryKey: REPO_B, path: 'packages/client/src/composer-api.ts' }],
  })
  assert.equal(reply.success, true)
})

test('validateReferencedFiles and pinnedThreadRepositories fail closed outside pinned repos', () => {
  const pinned = pinnedThreadRepositories({
    repositories: [
      { key: REPO_A, baseBranch: 'main' },
      { key: REPO_B, baseBranch: 'release/1' },
    ],
  })
  assert.deepEqual(pinned.map(r => r.key), [REPO_A, REPO_B])
  assert.deepEqual(pinnedThreadRepositories({ repositoryKey: REPO_A }), [{ key: REPO_A, baseBranch: null }])
  assert.deepEqual(pinnedThreadRepositories({}), [])

  assert.doesNotThrow(() => validateReferencedFiles([{ repositoryKey: REPO_A, path: 'README.md' }], pinned))
  assert.throws(
    () => validateReferencedFiles([{ repositoryKey: REPO_C, path: 'README.md' }], pinned),
    (error: unknown) => error instanceof ActionFailureError && error.code === 'projectRepositoryDenied',
  )
  assert.throws(
    () => validateReferencedFiles([{ repositoryKey: REPO_A, path: 'README.md' }], []),
    (error: unknown) => error instanceof ActionFailureError && error.code === 'projectRepositoryDenied',
  )
})

test('parseRepoFileMentionQuery trims, drops trailing empties, dedupes, caps limit at 50, and rejects bad params', () => {
  const envId = randomUUID()
  const parsed = parseRepoFileMentionQuery(new URLSearchParams({
    q: '  Mikka/README  ',
    limit: '200',
    environmentId: envId.toUpperCase(),
    repositoryKeys: ` ${REPO_A} , , ${REPO_B} , ${REPO_A} `,
    repositoryKey: REPO_A,
  }))
  assert.deepEqual(parsed, {
    environmentId: envId.toLowerCase(),
    repositoryKeys: [REPO_A, REPO_B],
    repositoryKey: REPO_A,
    query: 'Mikka/README',
    limit: 50,
  })

  const threadId = randomUUID()
  assert.deepEqual(parseRepoFileMentionQuery(new URLSearchParams({ threadId })), {
    threadId: threadId.toLowerCase(),
    query: '',
    limit: 25,
  })

  assert.throws(
    () => parseRepoFileMentionQuery(new URLSearchParams({ repositoryKeys: 'bad/key' })),
    (error: unknown) => error instanceof RepoFileMentionError && error.contractCode === 'VALIDATION_ERROR' && error.param === 'repositoryKeys',
  )
})

test('formatReferencedFilesManifest and formatReferencedFilesContext format pinned files and mergeReferenceContext truncates surrogate-safely', async () => {
  const files = [
    { repositoryKey: REPO_A, path: 'README.md' },
    { repositoryKey: REPO_C, path: 'ignored.md' },
  ]
  const repos = [{ key: REPO_A, baseBranch: 'main' }]
  const syncManifest = formatReferencedFilesManifest(files, repos)
  const manifest = await formatReferencedFilesContext(
    'owner-1',
    randomUUID(),
    files,
    repos,
    { fetchSnippets: false },
  )
  assert.ok(syncManifest)
  assert.equal(manifest, syncManifest)
  assert.match(syncManifest, /aspectly-labs\/mikka: README\.md/)
  assert.doesNotMatch(syncManifest, /ignored\.md/)

  const huge = '😀'.repeat(200)
  const truncated = mergeReferenceContext([huge], 100)
  assert.ok(truncated)
  assert.ok(truncated.length <= 100)
  assert.ok(truncated.endsWith('\n[Truncated]'))
  assert.equal(truncated.isWellFormed(), true)
})
