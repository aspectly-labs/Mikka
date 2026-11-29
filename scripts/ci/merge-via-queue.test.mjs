import assert from 'node:assert/strict'
import { test } from 'node:test'
import { MERGIFY_LOGIN, checkMainPush, judgeCommit, pushedCommits } from './merge-via-queue.mjs'

const sha = c => c.repeat(40)
const mergedPr = (number, mergeSha) => ({ number, merged_at: '2026-11-29T00:00:00Z', merge_commit_sha: mergeSha, base: { ref: 'main' } })

function fakeApi(answers) {
  return async path => {
    if (!(path in answers)) throw new Error(`GET ${path}: HTTP 404`)
    return answers[path]
  }
}

test('a PR merged by mergify[bot] passes', () => {
  const result = judgeCommit(sha('a'), [mergedPr(7, sha('a'))], { number: 7, merged_by: { login: MERGIFY_LOGIN } })
  assert.equal(result.ok, true)
})

test('a PR merged by anyone else fails, naming the PR and who merged it', () => {
  for (const login of ['alexj11324', 'devin-ai-integration[bot]']) {
    const result = judgeCommit(sha('a'), [mergedPr(608, sha('a'))], { number: 608, merged_by: { login } })
    assert.equal(result.ok, false)
    assert.match(result.message, /PR #608/)
    assert.ok(result.message.includes(`merged by ${login}`))
    assert.match(result.message, /@Mergifyio queue/)
  }
})

test('a commit that is no PR merge commit fails as a direct push', () => {
  assert.equal(judgeCommit(sha('a'), [], null).ok, false)
  // A PR that only contains the commit (not merged with it as its merge commit) does not count.
  const result = judgeCommit(sha('a'), [{ ...mergedPr(9, sha('b')) }, { number: 10, merged_at: null, merge_commit_sha: sha('a'), base: { ref: 'main' } }], null)
  assert.equal(result.ok, false)
  assert.match(result.message, /direct push/)
})

test('the pushed range is main\'s first parents from after back to before', () => {
  const compare = {
    status: 'ahead',
    commits: [
      { sha: sha('c'), parents: [{ sha: sha('0') }] }, // a PR commit, reached only as a second parent
      { sha: sha('1'), parents: [{ sha: sha('b') }, { sha: sha('c') }] },
      { sha: sha('2'), parents: [{ sha: sha('1') }, { sha: sha('d') }] },
    ],
  }
  assert.deepEqual(pushedCommits({ before: sha('b'), after: sha('2'), compare }), { shas: [sha('2'), sha('1')] })
  assert.deepEqual(pushedCommits({ before: null, after: sha('2'), compare: null }), { shas: [sha('2')] })
  assert.match(pushedCommits({ before: sha('b'), after: sha('2'), compare: { status: 'diverged', commits: [] } }).error, /force-pushed/)
})

test('one direct push among queue merges fails the whole push', async () => {
  const before = sha('b')
  const api = fakeApi({
    [`compare/${before}...${sha('2')}`]: {
      status: 'ahead',
      commits: [
        { sha: sha('1'), parents: [{ sha: before }, { sha: sha('c') }] },
        { sha: sha('2'), parents: [{ sha: sha('1') }] },
      ],
    },
    [`commits/${sha('1')}/pulls`]: [mergedPr(11, sha('1'))],
    'pulls/11': { number: 11, merged_by: { login: MERGIFY_LOGIN } },
    [`commits/${sha('2')}/pulls`]: [],
  })
  const result = await checkMainPush({ before, after: sha('2'), api })
  assert.equal(result.ok, false)
  assert.deepEqual(result.results.map(r => r.ok), [false, true])
})

test('a queue merge passes end to end; an API error fails closed', async () => {
  const before = sha('b')
  const answers = {
    [`compare/${before}...${sha('1')}`]: { status: 'ahead', commits: [{ sha: sha('1'), parents: [{ sha: before }, { sha: sha('c') }] }] },
    [`commits/${sha('1')}/pulls`]: [mergedPr(12, sha('1'))],
    'pulls/12': { number: 12, merged_by: { login: MERGIFY_LOGIN } },
  }
  assert.equal((await checkMainPush({ before, after: sha('1'), api: fakeApi(answers) })).ok, true)
  delete answers['pulls/12']
  await assert.rejects(checkMainPush({ before, after: sha('1'), api: fakeApi(answers) }), /HTTP 404/)
})
