import { execFileSync } from 'node:child_process'
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const workflow = '.github/workflows/ui-policy.yml'
const bot = 'mergify[bot]'
const sha = /^[a-f0-9]{40}$/
const git = (...args) => execFileSync('/usr/bin/git', args, { encoding: 'utf8', timeout: 4000 }).trim()

export function matchingRun(run, repo, workflowId) {
  return run.repository?.full_name === repo && run.head_repository?.full_name === repo
    && run.workflow_id === workflowId && run.path === workflow
    && run.event === 'pull_request' && run.actor?.login === bot
    && typeof run.head_branch === 'string' && run.head_branch.startsWith('mergify/merge-queue/') && sha.test(run.head_sha)
    && run.status === 'completed' && run.conclusion === 'success'
    && Number.isSafeInteger(run.id) && Number.isSafeInteger(run.run_attempt)
}

export function matchingCommit(commit, target, run) {
  return commit.sha === run.head_sha && commit.tree?.sha === target.tree
    && commit.parents?.[0]?.sha === target.base
}

export function requiredJobs(plan) {
  const names = ['CI OK']
  if (plan.core === 'true') names.push(...[1, 2, 3].map(i => `Core unit checks (${i}/3)`))
  if (plan.integration === 'true') names.push('Integration unit checks')
  if (plan.db === 'true') {
    if (!Array.isArray(plan.shards) || !plan.shards.length || !Array.isArray(plan.suites) || !plan.suites.length)
      throw new Error('empty database coverage')
    names.push(...plan.shards.map(shard => `Database checks (${shard})`))
  }
  return names
}

function expectedStep(name) {
  if (name.startsWith('Core unit checks')) return 'Run selected core tasks through Nx Core'
  if (name === 'Integration unit checks') return 'Run selected integration tasks through Nx Core'
  if (name.startsWith('Database checks')) return 'Required DB suites (temporary Postgres 17, no skips)'
  return 'Require every selected CI job; accept only selected skips'
}

export function qualifies(receipt, target, run, jobs) {
  if (receipt?.version !== 1 || receipt.repo !== target.repo
    || receipt.base !== target.base || receipt.tree !== target.tree
    || receipt.head !== run.head_sha || receipt.run !== run.id || receipt.attempt !== run.run_attempt
    || JSON.stringify(receipt.plan) !== JSON.stringify(target.plan)) return false
  return requiredJobs(target.plan).every(name => {
    const matches = jobs.filter(job => job.name === name)
    return matches.length === 1 && matches[0].head_sha === run.head_sha && matches[0].status === 'completed'
      && matches[0].conclusion === 'success'
      && matches[0].steps?.some(step => step.name === expectedStep(name) && step.status === 'completed' && step.conclusion === 'success')
  })
}

function planFromEnv(env) {
  return {
    full: env.CI_PREVIOUS_FULL, core: env.CI_PREVIOUS_CORE, integration: env.CI_PREVIOUS_INTEGRATION, db: env.CI_PREVIOUS_DB,
    units: JSON.parse(env.CI_PREVIOUS_UNITS), suites: JSON.parse(env.CI_PREVIOUS_SUITES),
    shards: JSON.parse(env.CI_PREVIOUS_MATRIX).shard,
  }
}

function targetFor(env, base) {
  if (!sha.test(base) || env.CI_PREVIOUS_POLICY !== base || !['true', 'false'].includes(env.CI_PREVIOUS_FULL)
    || !['true', 'false'].includes(env.CI_PREVIOUS_CORE)
    || !['true', 'false'].includes(env.CI_PREVIOUS_INTEGRATION) || !['true', 'false'].includes(env.CI_PREVIOUS_DB))
    throw new Error('no trusted selection')
  return { repo: env.GITHUB_REPOSITORY, base, tree: git('rev-parse', 'HEAD^{tree}'), plan: planFromEnv(env) }
}

export async function main(env = process.env, fetchActions = fetch) {
  const event = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, 'utf8'))
  if (process.argv[2] === 'record') {
    const pr = event.pull_request
    if (env.GITHUB_EVENT_NAME !== 'pull_request' || pr?.user?.login !== bot
      || pr.base.ref !== 'main' || pr.head.repo.full_name !== env.GITHUB_REPOSITORY
      || !pr.head.ref.startsWith('mergify/merge-queue/')) return
    const target = targetFor(env, pr.base.sha)
    const [first, second, ...rest] = git('show', '-s', '--format=%P', 'HEAD').split(' ')
    const checkout = git('rev-parse', 'HEAD')
    // A PR's tested checkout can be GitHub's merge ref, not the REST run's head.
    if (!sha.test(pr.head.sha) || (checkout !== pr.head.sha && (first !== pr.base.sha || second !== pr.head.sha || rest.length))) return
    writeFileSync(join(env.RUNNER_TEMP, 'postmerge-ci-proof.json'), JSON.stringify({
      version: 1, ...target, head: pr.head.sha, run: Number(env.GITHUB_RUN_ID), attempt: Number(env.GITHUB_RUN_ATTEMPT),
    }))
    return
  }
  // Missing metadata, an older workflow, or unavailable Actions API means run
  // the current validation. Nothing in this path applies to a protected PR.
  if (env.GITHUB_EVENT_NAME !== 'push' || env.GITHUB_REF !== 'refs/heads/main' || !env.GITHUB_TOKEN) return
  try {
    if (![event.before, event.after].every(value => sha.test(value)) || git('rev-parse', 'HEAD') !== event.after
      || git('rev-parse', 'HEAD^1') !== event.before) return
    if (git('diff', '--name-only', event.before, event.after, '--', '.github', 'scripts/ci')) return
    const target = targetFor(env, event.before)
    if (requiredJobs(target.plan).length === 1) return
    if (target.repo.toLowerCase() !== 'aspectly-labs/mikka') return
    const root = 'https://api.github.com/repos/aspectly-labs/Mikka'
    const headers = { authorization: `Bearer ${env.GITHUB_TOKEN}`, accept: 'application/vnd.github+json' }
    const signal = AbortSignal.timeout(10000)
    const restOptions = { headers, signal, redirect: 'error' }
    const json = async (pending) => {
      const response = await pending
      if (!response.ok) throw new Error('Actions data unavailable')
      return await response.json()
    }
    const runId = Number(env.GITHUB_RUN_ID)
    if (!Number.isSafeInteger(runId) || runId <= 0) return
    const current = await json(fetchActions(`${root}/actions/runs/${encodeURIComponent(runId)}`, restOptions))
    if (!Number.isSafeInteger(current.workflow_id) || current.workflow_id <= 0 || current.path !== workflow || current.repository?.full_name !== target.repo || current.head_sha !== event.after) return
    const { workflow_runs: runs } = await json(fetchActions('https://api.github.com/repos/aspectly-labs/Mikka/actions/workflows/ui-policy.yml/runs?event=pull_request&status=success&actor=mergify%5Bbot%5D&per_page=20', restOptions))
    for (const run of runs.filter(run => matchingRun(run, target.repo, current.workflow_id))) {
      const { artifacts } = await json(fetchActions(`${root}/actions/runs/${encodeURIComponent(run.id)}/artifacts?name=postmerge-ci-proof-${encodeURIComponent(run.run_attempt)}`, restOptions))
      const found = artifacts.filter(a => !a.expired && a.name === `postmerge-ci-proof-${run.run_attempt}`
        && Number.isSafeInteger(a.id) && a.size_in_bytes > 0 && a.size_in_bytes < 32768
        && a.workflow_run?.id === run.id && a.workflow_run.head_sha === run.head_sha)
      if (found.length !== 1) continue
      const response = await fetchActions(`${root}/actions/artifacts/${encodeURIComponent(found[0].id)}/zip`, { headers, signal })
      if (!response.ok) continue
      const bytes = Buffer.from(await response.arrayBuffer())
      if (bytes.length > 32768) continue
      const dir = mkdtempSync(join(tmpdir(), 'mikka-ci-proof-'))
      let proof
      try {
        const archive = join(dir, 'proof.zip')
        writeFileSync(archive, bytes)
        proof = JSON.parse(execFileSync('/usr/bin/unzip', ['-p', archive, 'postmerge-ci-proof.json'], {
          encoding: 'utf8', maxBuffer: 32768, timeout: 2000,
        }))
      } catch { continue } finally { rmSync(dir, { recursive: true, force: true }) }
      if (proof.base !== target.base || proof.tree !== target.tree) continue
      // An artifact is not independent authority for the Git tree or its base.
      const commit = await json(fetchActions(`${root}/git/commits/${encodeURIComponent(run.head_sha)}`, restOptions))
      if (!matchingCommit(commit, target, run)) continue
      const { jobs } = await json(fetchActions(`${root}/actions/runs/${encodeURIComponent(run.id)}/attempts/${encodeURIComponent(run.run_attempt)}/jobs?per_page=100`, restOptions))
      if (!qualifies(proof, target, run, jobs)) continue
      const url = `${env.GITHUB_SERVER_URL}/${target.repo}/actions/runs/${run.id}/attempts/${run.run_attempt}`
      appendFileSync(env.GITHUB_OUTPUT, `reused_run=${run.id}\n`)
      appendFileSync(env.GITHUB_STEP_SUMMARY, `\nPostmerge: [same-tree queue proof](${url}) covers ${requiredJobs(target.plan).slice(1).join(', ')}. Main-only checks still run.\n`)
      return
    }
  } catch {
    console.log('No reusable queue proof; run the normal main checks.')
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main()
