import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import type { TestContext } from 'node:test'
import { startGitHubAccessHttp } from '../fakes/github-access-http.mjs'
import { buildGitHubManifest } from '../../lib/coding-workspace/diff/github-manifest'
import { gitBlobHash } from '../../lib/coding-workspace/diff/patch'
import { manifestRevision } from '../../lib/coding-workspace/diff/store'

/** The existing loopback GitHub peer supplies only provider HTTP. Callers
 * retain their original real queue, Factory, writer, transaction and claim. */
export async function nativeFeedbackGitHub(context: TestContext, input: {
  userId: string; runId: string; repoId: string; fullName: string; number: number;
  baseSha: string; headSha: string; baseTree: string; headTree: string;
  files: { path: string; before: Buffer; after: Buffer; patch: string }[];
}) {
  const repositoryId = '61393725', githubAccountId = '9100001', token = 'synthetic-native-feedback-' + randomUUID()
  const path = '/repos/' + input.fullName, pullUrl = `https://github.com/${input.fullName}/pull/${input.number}`
  const reviewId = '9007199254741001', errors: unknown[] = []
  let receipt: Record<string, unknown> | undefined, inline: Record<string, unknown>[] = []
  const environment = { GITHUB_APP_ID: '4840908', GITHUB_CLIENT_ID: 'native-feedback-fixture', GITHUB_CLIENT_SECRET: 'synthetic-native-feedback' }
  const prior = Object.fromEntries(Object.keys(environment).map(key => [key, process.env[key]]))
  Object.assign(process.env, environment)
  const peer = await startGitHubAccessHttp({
    getUser: request => request.headers.authorization === 'Bearer ' + token ? { id: githubAccountId, login: 'native-feedback-fixture' } : null,
    getRepositories: () => [{ id: repositoryId, full_name: input.fullName, private: true }],
    onRequest: async (url, request, body) => {
      if (!url.pathname.startsWith(path + '/')) return undefined
      try {
        assert.equal(request.headers.authorization, 'Bearer ' + token)
        if (request.method === 'GET') {
          if (url.pathname === `${path}/pulls/${input.number}`) return Response.json({ number: input.number, html_url: pullUrl,
            state: 'open', merged: false, changed_files: input.files.length,
            base: { sha: input.baseSha, repo: { id: repositoryId, full_name: input.fullName } }, head: { sha: input.headSha } })
          if (url.pathname === `${path}/compare/${input.baseSha}...${input.headSha}`)
            return Response.json({ base_commit: { sha: input.baseSha }, merge_base_commit: { sha: input.baseSha } })
          if (url.pathname === `${path}/pulls/${input.number}/files`) return Response.json(input.files.map(file => ({ filename: file.path,
            status: 'modified', sha: gitBlobHash(file.after, input.headSha), additions: 1, deletions: 1, patch: file.patch })))
          for (const side of ['before', 'after'] as const) {
            const sha = side === 'before' ? input.baseSha : input.headSha, tree = side === 'before' ? input.baseTree : input.headTree
            if (url.pathname === `${path}/git/commits/${sha}`) return Response.json({ sha, tree: { sha: tree } })
            if (url.pathname === `${path}/git/trees/${tree}`) return Response.json({ sha: tree, truncated: false,
              tree: input.files.map(file => ({ path: file.path, type: 'blob', mode: '100644', sha: gitBlobHash(file[side], input.headSha), size: file[side].length })) })
            for (const file of input.files) {
              const bytes = file[side], blob = gitBlobHash(bytes, input.headSha)
              if (url.pathname === `${path}/git/blobs/${blob}`) return Response.json({ sha: blob, size: bytes.length, encoding: 'base64', content: bytes.toString('base64') })
            }
          }
          if (url.pathname === `${path}/pulls/${input.number}/reviews`) return Response.json(receipt ? [receipt] : [])
          if (url.pathname === `${path}/pulls/${input.number}/comments`) return Response.json(inline)
        }
        if (request.method === 'POST' && url.pathname === `${path}/pulls/${input.number}/reviews`) {
          const payload = JSON.parse(body) as { commit_id: string; event: string; body: string;
            comments: { body: string; path: string; side: string; line: number; start_line?: number; start_side?: string }[] }
          assert.equal(payload.commit_id, input.headSha); assert.equal(payload.event, 'REQUEST_CHANGES')
          receipt = { id: reviewId, body: payload.body, user: { id: githubAccountId }, html_url: `${pullUrl}#pullrequestreview-${reviewId}`,
            pull_request_url: `https://api.github.com${path}/pulls/${input.number}`, commit_id: input.headSha,
            state: 'CHANGES_REQUESTED', submitted_at: new Date().toISOString() }
          inline = payload.comments.map((comment, index) => ({ id: String(9007199254741100n + BigInt(index)),
            pull_request_review_id: reviewId, user: { id: githubAccountId }, pull_request_url: `https://api.github.com${path}/pulls/${input.number}`,
            body: comment.body, path: comment.path, side: comment.side, start_side: comment.start_side ?? null,
            original_line: comment.line, original_start_line: comment.start_line ?? null, original_commit_id: input.headSha, in_reply_to_id: null }))
          return Response.json(receipt)
        }
        throw new Error('Unexpected native feedback fixture provider operation')
      } catch (error) { errors.push(error); throw error }
    },
  })
  context.after(async () => {
    await peer.close()
    for (const [key, value] of Object.entries(prior)) if (value === undefined) delete process.env[key]; else process.env[key] = value
    assert.deepEqual(errors, [], 'the real provider HTTP peer completed its declared operations')
  })
  context.mock.method(globalThis, 'fetch', peer.routeFetch())
  const { saveGitHubConnection } = await import('../../lib/github/connection')
  await saveGitHubConnection(input.userId, { githubAccountId, githubLogin: 'native-feedback-fixture' },
    { access_token: token, expires_in: 3600 })
  const tree = (side: 'before' | 'after') => new Map(input.files.map(file => [file.path,
    { sha: gitBlobHash(file[side], input.headSha), mode: '100644', size: file[side].length }]))
  const files = buildGitHubManifest({ repoId: input.repoId, repositoryId, baseSha: input.baseSha, headSha: input.headSha,
    before: tree('before'), after: tree('after'), nativeFiles: input.files.map(file => ({ path: file.path, previousPath: null,
      status: 'modified', sha: gitBlobHash(file.after, input.headSha), additions: 1, deletions: 1,
      patchSha256: createHash('sha256').update(file.patch).digest('hex'), page: 1 })) })
  const sourceVersion = manifestRevision('pull_request', input.baseSha, input.headSha, null, files,
    { kind: 'github', repositoryId, pullRequestNumber: input.number, pullRequestBaseSha: input.baseSha, manifestComplete: true }).version
  return { nativeRef: { runId: input.runId, repoId: input.repoId, repositoryId, number: input.number, baseSha: input.baseSha, headSha: input.headSha },
    sourceVersion, pullUrl, requests: peer.requests, posts: () => peer.requests.filter(request => request.method === 'POST') }
}
