#!/usr/bin/env node
// Every PR reaches `main` only through the Mergify merge queue (Alex, 2026-11-29;
// docs/design/decisions/2026-11-29-1700-merge-only-via-mergify-queue.md). GitHub branch
// protection cannot enforce that here, so this check catches a bypass after the fact: on each
// push to `main` it walks the pushed first-parent commits and fails unless every one is the merge
// commit of a PR that `mergify[bot]` merged. The queue's `merge_method: merge` gives each PR of a
// batch its own merge commit, merged by `mergify[bot]`, so a batch needs no other exception.
//
// Usage (GitHub Actions, push to main):
//   GITHUB_TOKEN=… GITHUB_REPOSITORY=owner/repo node scripts/ci/merge-via-queue.mjs --before <sha> --after <sha>
import { pathToFileURL } from 'node:url'

export const MERGIFY_LOGIN = 'mergify[bot]'
/** A push longer than this many first-parent commits is not a queue merge; it fails rather than paging on. */
export const MAX_PUSHED_COMMITS = 50
const SHA40 = /^[0-9a-f]{40}$/
const ZERO = '0'.repeat(40)
const HOW = 'Merge to `main` only by commenting `@Mergifyio queue` on the PR; never with the merge button, the merge API, `gh pr merge` or an agent\'s merge tool. A break-glass merge needs Alex\'s direct approval recorded in the PR.'

const short = sha => String(sha ?? '').slice(0, 9)

/**
 * The first-parent commits a push added to `main`, newest first. `compare` is GitHub's
 * `GET compare/{before}...{after}` response, or null when there is no previous head.
 * Returns `{ shas }` or `{ error }`.
 */
export function pushedCommits({ before, after, compare }) {
  if (!SHA40.test(after ?? '')) return { error: `invalid pushed head ${JSON.stringify(after)}` }
  if (!before || before === ZERO) return { shas: [after] }
  if (!SHA40.test(before)) return { error: `invalid previous head ${JSON.stringify(before)}` }
  if (compare?.status !== 'ahead') {
    return { error: `main moved from ${short(before)} to ${short(after)} without adding to it (compare status: ${compare?.status ?? 'unknown'}); history was rewritten or force-pushed` }
  }
  const parents = new Map((compare.commits ?? []).map(commit => [commit.sha, (commit.parents ?? []).map(parent => parent.sha)]))
  const shas = []
  for (let sha = after; sha !== before; sha = parents.get(sha)?.[0]) {
    if (!parents.has(sha) || shas.length >= MAX_PUSHED_COMMITS) {
      return { error: `could not walk main's first parents from ${short(after)} back to ${short(before)} within ${MAX_PUSHED_COMMITS} commits` }
    }
    shas.push(sha)
  }
  return { shas }
}

/**
 * Judge one pushed commit. `pulls` is `GET commits/{sha}/pulls`; `pull` is `GET pulls/{n}` of the PR
 * whose merge commit is `sha` (only that endpoint carries `merged_by`). Returns `{ ok, sha, pr?, mergedBy?, message }`.
 */
export function judgeCommit(sha, pulls, pull) {
  const merged = (pulls ?? []).find(pr => pr?.merged_at && pr.merge_commit_sha === sha && pr.base?.ref === 'main')
  if (!merged) {
    return { ok: false, sha, message: `${short(sha)} is not the merge commit of any PR into main: a direct push. ${HOW}` }
  }
  const mergedBy = pull?.merged_by?.login ?? null
  if (pull?.number !== merged.number || mergedBy !== MERGIFY_LOGIN) {
    return {
      ok: false,
      sha,
      pr: merged.number,
      mergedBy,
      message: `PR #${merged.number} (${short(sha)}) was merged by ${mergedBy ?? 'an unknown account'}, not by the Mergify queue (${MERGIFY_LOGIN}). ${HOW}`,
    }
  }
  return { ok: true, sha, pr: merged.number, mergedBy, message: `PR #${merged.number} (${short(sha)}) was merged by the Mergify queue.` }
}

/**
 * Check one push to main. `api(path)` returns the parsed JSON of `GET /repos/{owner}/{repo}/{path}`
 * and throws on an HTTP error (the check then fails closed). Returns `{ ok, results, error? }`.
 */
export async function checkMainPush({ before, after, api }) {
  const range = pushedCommits({
    before,
    after,
    compare: before && before !== ZERO && SHA40.test(before) ? await api(`compare/${before}...${after}`) : null,
  })
  if (range.error) return { ok: false, results: [], error: range.error }
  const results = []
  for (const sha of range.shas) {
    const pulls = await api(`commits/${sha}/pulls`)
    const merged = (pulls ?? []).find(pr => pr?.merged_at && pr.merge_commit_sha === sha && pr.base?.ref === 'main')
    results.push(judgeCommit(sha, pulls, merged ? await api(`pulls/${merged.number}`) : null))
  }
  return { ok: results.every(result => result.ok), results }
}

export function githubApi({ repository, token, fetchImpl = fetch }) {
  return async path => {
    const response = await fetchImpl(`https://api.github.com/repos/${repository}/${path}`, {
      headers: {
        accept: 'application/vnd.github+json',
        'x-github-api-version': '2022-11-28',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
    })
    if (!response.ok) throw new Error(`GET ${path}: HTTP ${response.status}`)
    return response.json()
  }
}

function parseArgs(argv) {
  const opts = {}
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--before') opts.before = String(argv[++i] ?? '').toLowerCase()
    else if (argv[i] === '--after') opts.after = String(argv[++i] ?? '').toLowerCase()
    else throw new Error(`unknown argument ${argv[i]}`)
  }
  return opts
}

async function main() {
  const { before, after } = parseArgs(process.argv.slice(2))
  const repository = process.env.GITHUB_REPOSITORY
  if (!repository) throw new Error('GITHUB_REPOSITORY is required')
  const result = await checkMainPush({ before, after, api: githubApi({ repository, token: process.env.GITHUB_TOKEN }) })
  if (result.error) console.log(`::error title=Merged outside the Mergify queue::${result.error} ${HOW}`)
  for (const entry of result.results) {
    console.log(entry.ok ? entry.message : `::error title=Merged outside the Mergify queue::${entry.message}`)
  }
  process.exitCode = result.ok ? 0 : 1
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main().catch(error => {
    console.log(`::error title=Merge-via-queue check failed::could not verify who merged this push (${error?.message ?? error}); failing closed.`)
    process.exitCode = 1
  })
}
