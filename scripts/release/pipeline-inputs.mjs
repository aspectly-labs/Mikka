import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { validateHistoricalReleaseManifest, validateReleaseManifest } from './service-builds.mjs'
import { actionsMikkaRepository, officialMikkaRepository, operationsRepositoryId, publicRepositoryId } from '../cloudflare-source.mjs'
import { verifyPublicReceipt, verifyPublishedArtifact } from '../cloudflare-cloud-ci.mjs'
import { checkedReleasePolicy, committedPromoters, isPromoter, policyFromContents, POLICY_PATH, requireCommittedPromoters, requirePromoters } from './release-policy.mjs'
import { runReleaseChecks } from './release-checks.mjs'
import { isRebuildDispatcher, isReleaseBot, productionReleaseRun, rebuildDispatchers, RELEASE_BOT, trustedRebuildRun } from './rebuild-provenance.mjs'

const trustedActors = { owner: { id: '183887963', login: 'alexj11324' },
  mergeQueue: { id: '118344674', login: 'github-merge-queue[bot]' }, mergify: { id: '37929162', login: 'mergify[bot]' } }
const trustedActor = (actor, automatic) => String(actor?.id) === trustedActors.owner.id
  || (automatic && [trustedActors.mergeQueue, trustedActors.mergify].some(value => String(actor?.id) === value.id && actor?.login === value.login))
// Mergify admits its own merge-triggered attempt, not a re-run of another publisher's run.
const trustedTrigger = (run, automatic) => trustedActor(run.triggering_actor, automatic)
  && (String(run.actor?.id) === trustedActors.mergify.id
    ? [trustedActors.mergify, trustedActors.owner].some(value => String(run.triggering_actor?.id) === value.id && run.triggering_actor?.login === value.login)
    : String(run.triggering_actor?.id) !== trustedActors.mergify.id)

export const repository = 'alexj11324/Mikka'
const producer = '.github/workflows/cloudflare-api-image.yml'
const deployment = '.github/workflows/cloudflare-app-deploy.yml'
const qualification = '.github/workflows/cloud-services-ci.yml'
const qualificationFirstAttempt = 1
const number = /^[1-9][0-9]{0,15}$/
const sha = /^[a-f0-9]{40}$/
const commitSha = value => typeof value === 'string' && sha.test(value)
const archiveDigest = /^sha256:[a-f0-9]{64}$/
const apiRoot = 'https://api.github.com/repositories/'

function checkedRunScope(run, path) {
  for (const key of ['repository', 'head_repository']) {
    assert.ok(officialMikkaRepository(run[key]?.full_name, String(run[key]?.id)), 'pipeline_run_repository_scope')
    assert.equal(run[key].fork, false, 'pipeline_run_fork_rejected')
    assert.equal(run[key].private, false, 'pipeline_run_repository_private')
  }
  assert.equal(run.path, path, 'pipeline_run_workflow_mismatch')
  assert.equal(run.head_branch, 'main', 'pipeline_run_branch_required')
}

function checkedRunReference(run) {
  assert.ok(commitSha(run.head_sha), 'pipeline_run_sha_required')
  assert.match(String(run.id), number, 'pipeline_run_id_required')
  assert.match(String(run.run_attempt), number, 'pipeline_run_attempt_required')
}

function checkedRunMetadata(run, { event, successful = true } = {}) {
  checkedRunReference(run)
  assert.equal(run.status, 'completed', 'pipeline_run_incomplete')
  if (successful) assert.equal(run.conclusion, 'success', 'pipeline_run_unsuccessful')
  if (event) assert.equal(run.event, event, 'pipeline_run_event_mismatch')
}

export function checkedRun(run, path, { event, successful = true, automaticDeployment = false } = {}) {
  checkedRunScope(run, path)
  const automatic = (path === producer && run.event === 'push') || (automaticDeployment && path === deployment && run.event === 'workflow_run')
  // Dispatch runs are gated by repository write access, not a fixed actor list.
  const dispatch = run.event === 'workflow_dispatch'
  // Staging started by the completion of a trusted rebuild (decision 2026-12-01-1200) carries its dispatcher.
  const rebuildTriggered = automaticDeployment && path === deployment && run.event === 'workflow_run'
    && isRebuildDispatcher(run.actor) && String(run.triggering_actor?.id) === String(run.actor?.id) && run.triggering_actor?.login === run.actor?.login
  if (!dispatch && !rebuildTriggered) {
    assert.ok(trustedActor(run.actor, automatic), 'pipeline_run_actor_untrusted')
    assert.ok(trustedTrigger(run, automatic), 'pipeline_run_trigger_untrusted')
  }
  checkedRunMetadata(run, { event, successful })
  return run
}

/** A CI build of a main commit: its `push` run, or a trusted rebuild (a promoter's or the release bot's
 * first-attempt dispatch of the producer on main with no overlay input, decision 2026-12-01-1200). */
export function checkedBuild(run) {
  if (run?.event !== 'workflow_dispatch') return checkedRun(run, producer, { event: 'push' })
  checkedRunScope(run, producer)
  assert.ok(trustedRebuildRun(run), 'pipeline_run_actor_untrusted')
  checkedRunMetadata(run, { event: 'workflow_dispatch' })
  return run
}

/** Do not deploy an older candidate after it has waited for the deployment
 * lease. Every main push produces a manifest; the latest build's completion
 * starts its own run. Superseded runs are recorded, never counted as releases. */
export function selectAutomaticCandidate(event, actualRun, mainSha) {
  assert.ok(officialMikkaRepository(event?.repository?.full_name, String(event?.repository?.id)), 'pipeline_event_repository_scope')
  assert.equal(event.action, 'completed', 'pipeline_event_action_required')
  checkedBuild(actualRun)
  for (const field of ['id', 'run_attempt', 'head_sha', 'event', 'head_branch', 'status', 'conclusion'])
    assert.equal(event.workflow_run?.[field], actualRun[field], 'pipeline_event_run_mismatch')
  assert.match(mainSha ?? '', sha, 'pipeline_main_sha_required')
  return actualRun.head_sha === mainSha ? 'selected' : 'superseded'
}

const preWriteSteps = ['artifacts', 'existing-resources']

/** A completed rollback makes its previous manifest current again. A failed
 * deployment must be recovered explicitly before another automatic writer. */
export function baselineOrigin(summary, target = 'staging') {
  assert.equal(summary?.version, 1, 'pipeline_summary_version_required')
  assert.equal(summary.target, target, 'pipeline_summary_target_mismatch')
  if (summary.rollback?.status === 'passed') return summary.previousOrigin ?? null
  // The publisher reads artifacts and observes every existing resource before its first migration or
  // service write. A run that failed at one of those two steps changed nothing, so its baseline stands.
  if (summary.status === 'failed' && preWriteSteps.includes(summary.failedStep) && summary.rollback === undefined
    && summary.admission === undefined) return summary.previousOrigin ?? null
  assert.equal(summary.status, 'passed', 'pipeline_previous_release_requires_recovery')
  assert.equal(summary.verification?.status, 'pass', 'pipeline_summary_verification_required')
  return summary.origin
}

export function artifactFor(run, artifacts, prefix) {
  const expected = `${prefix}-${run.id}-${run.run_attempt}`
  const matching = artifacts.filter(artifact => artifact.name === expected && !artifact.expired)
  assert.equal(matching.length, 1, 'pipeline_original_artifact_required')
  return checkedArtifactIdentity(run, matching[0])
}

function checkedArtifactIdentity(run, artifact) {
  assert.match(String(artifact.id), number, 'pipeline_artifact_id_required')
  assert.equal(artifact.workflow_run?.id, run.id, 'pipeline_artifact_run_mismatch')
  assert.equal(artifact.workflow_run?.head_sha, run.head_sha, 'pipeline_artifact_sha_mismatch')
  assert.equal(artifact.workflow_run?.head_branch, run.head_branch, 'pipeline_artifact_branch_mismatch')
  assert.equal(artifact.workflow_run?.repository_id, 1427517699, 'pipeline_artifact_repository_scope')
  assert.equal(artifact.workflow_run?.head_repository_id, 1427517699, 'pipeline_artifact_repository_scope')
  assert.match(artifact.digest ?? '', archiveDigest, 'pipeline_artifact_digest_required')
  assert.ok(artifact.size_in_bytes > 0 && artifact.size_in_bytes <= 4 * 1024 * 1024, 'pipeline_artifact_size_invalid')
  return artifact
}

export async function github(path, { token, method = 'GET', body, bytes = false } = {}) {
  assert.ok(typeof path === 'string' && !path.startsWith('/') && !path.includes('://'), 'pipeline_path_invalid')
  const prefix = path.startsWith(repository + '/') ? repository + '/' : 'alexj11324/mikka-cloud/'
  assert.ok(path.startsWith(prefix), 'pipeline_repository_scope')
  const repositoryId = prefix === repository + '/' ? publicRepositoryId : operationsRepositoryId
  token ??= repositoryId === publicRepositoryId
    ? process.env.MIKKA_PUBLIC_ACTIONS_TOKEN ?? process.env.GH_TOKEN ?? process.env.GITHUB_TOKEN
    : process.env.GH_TOKEN
  assert.ok(token, 'pipeline_github_identity_required')
  const requestPath = path.split(/[?#]/, 1)[0]
  const retryEvidence = method === 'GET' && repositoryId === publicRepositoryId
    && /^actions\/(?:runs\/\d+\/attempts\/\d+\/jobs|jobs\/\d+\/logs)$/.test(requestPath.slice(prefix.length))
  const signal = AbortSignal.timeout(60_000)
  for (let attempt = 0; ; attempt++) {
    let response
    try {
      response = await fetch(apiRoot + repositoryId + '/' + path.slice(prefix.length), { method, headers: {
        authorization: `Bearer ${token}`, accept: 'application/vnd.github+json',
        'x-github-api-version': '2022-11-28', ...(body ? { 'content-type': 'application/json' } : {}),
      }, ...(body ? { body: JSON.stringify(body) } : {}), signal })
    } catch (error) {
      if (retryEvidence && attempt === 0 && !signal.aborted) continue
      throw Object.assign(new Error('pipeline_github_request_failed', { cause: error }), { path: requestPath })
    }
    if (response.ok) return bytes ? Buffer.from(await response.arrayBuffer()) : response.json()
    if (retryEvidence && attempt === 0 && !signal.aborted && [500, 502, 503, 504].includes(response.status)) {
      await response.body?.cancel().catch(() => {})
      continue
    }
    throw Object.assign(new Error('pipeline_github_request_rejected'), { status: response.status, path: requestPath })
  }
}

async function pages(api, path, key, { completeQualification = false } = {}) {
  const result = []
  const ids = completeQualification ? new Set() : null
  let total
  for (let page = 1; ; page++) {
    const value = await api(`${repository}/${path}${path.includes('?') ? '&' : '?'}per_page=100&page=${page}`)
    assert.ok(Array.isArray(value?.[key]), 'pipeline_inventory_response_invalid')
    if (completeQualification) {
      const code = 'pipeline_operations_qualification_inventory_unproven'
      const reported = value.total_count
      assert.ok(Number.isSafeInteger(reported) && reported >= 0 && (total === undefined || total === reported), code)
      total = reported
      assert.equal(value[key].length, Math.min(100, total - result.length), code)
      for (const row of value[key]) {
        const id = qualificationId(row?.id)
        assert.ok(id && !ids.has(id), code)
        if (key === 'artifacts' || key === 'jobs') assert.ok(qualificationName(row.name), code)
        ids.add(id)
      }
    }
    result.push(...value[key])
    if (result.length >= value.total_count || value[key].length < 100) return result
    assert.ok(page < 100, 'pipeline_inventory_too_large')
  }
}

export function readArtifactMembers(bytes, artifact) {
  assert.equal(bytes.length, artifact.size_in_bytes, 'pipeline_artifact_size_mismatch')
  assert.equal('sha256:' + createHash('sha256').update(bytes).digest('hex'), artifact.digest, 'pipeline_artifact_digest_mismatch')
  let text
  try {
    text = execFileSync('python3', ['-c', String.raw`
import io,json,stat,sys,zipfile
allowed={'release-manifest.json','previous-manifest.json','pipeline-summary.json','receipt.json'}
with zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read())) as archive:
    entries=archive.infolist()
    if not 1 <= len(entries) <= 4: raise ValueError('entries')
    seen=set(); result={}; total=0
    for entry in entries:
        if entry.orig_filename not in allowed or entry.orig_filename in seen: raise ValueError('name')
        seen.add(entry.orig_filename)
        if stat.S_IFMT(entry.external_attr >> 16) not in (0,stat.S_IFREG) or entry.flag_bits & 1: raise ValueError('type')
        total += entry.file_size
        if total > 4*1024*1024: raise ValueError('size')
        result[entry.orig_filename]=json.loads(archive.read(entry))
    print(json.dumps(result))
`], { input: bytes, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, timeout: 30000, stdio: ['pipe', 'pipe', 'pipe'] })
  } catch { throw new Error('pipeline_artifact_format_invalid') }
  return JSON.parse(text)
}

async function members(api, run, prefix) {
  const artifacts = await pages(api, `actions/runs/${run.id}/artifacts`, 'artifacts')
  const artifact = artifactFor(run, artifacts, prefix)
  const bytes = await api(`${repository}/actions/artifacts/${artifact.id}/zip`, { bytes: true })
  return { artifact, files: readArtifactMembers(bytes, artifact) }
}

async function releasePacket(api, runId, runAttempt) {
  assert.match(String(runId ?? ''), number, 'pipeline_release_run_required')
  const path = runAttempt ? `actions/runs/${runId}/attempts/${runAttempt}` : `actions/runs/${runId}`
  const run = checkedBuild(await api(`${repository}/${path}`))
  assert.equal(String(run.id), String(runId), 'pipeline_release_run_mismatch')
  if (runAttempt) assert.equal(String(run.run_attempt), String(runAttempt), 'pipeline_release_attempt_mismatch')
  const packet = await members(api, run, 'release-manifest')
  assert.deepEqual(Object.keys(packet.files), ['release-manifest.json'], 'pipeline_release_member_required')
  const manifest = packet.files['release-manifest.json']
  assert.ok(manifest && typeof manifest === 'object' && !Array.isArray(manifest), 'pipeline_release_manifest_required')
  assert.equal(manifest.sourceCommit, run.head_sha, 'pipeline_release_source_mismatch')
  return { run, manifest,
    origin: { runId: String(run.id), runAttempt: String(run.run_attempt), artifactId: String(packet.artifact.id) } }
}

async function release(api, runId, runAttempt) {
  const result = await releasePacket(api, runId, runAttempt)
  validateReleaseManifest(result.manifest)
  return result
}

// Only already-published state and rollback use the historical reader. Every
// forward staging/production candidate goes through the strict v2 reader above.
async function historicalRelease(api, runId, runAttempt) {
  const result = await releasePacket(api, runId, runAttempt)
  validateHistoricalReleaseManifest(result.manifest)
  return result
}

export async function priorDeployment(api, currentRun, selectedRun, target = 'staging') {
  const runs = selectedRun ? [await api(`${repository}/actions/runs/${selectedRun}`)]
    : await pages(api, 'actions/workflows/cloudflare-app-deploy.yml/runs?branch=main', 'workflow_runs')
  // Run creation/start timestamps include time waiting for the concurrency group. Only the
  // actual Deploy-step intervals prove writer order; equal or overlapping intervals are ambiguous.
  let found, foundInterval
  for (const latest of runs) {
    const isCurrent = String(latest.id) === String(currentRun)
    if (!isCurrent && latest.status !== 'completed') continue
    assert.ok(Number.isSafeInteger(latest.run_attempt) && latest.run_attempt > 0, 'pipeline_deployment_attempt_required')
    if (!selectedRun && !isCurrent && found && latest.run_attempt === 1) {
      const updated = githubRunTime(latest.updated_at)
      const started = githubRunTime(latest.run_started_at)
      // A completed first attempt last updated before the verified Deploy step began
      // cannot contain a newer or overlapping writer. Reruns still need per-attempt evidence.
      if (updated >= started && updated < foundInterval.start) {
        checkedRunScope(latest, deployment)
        checkedRunMetadata(latest, { successful: false })
        continue
      }
    }
    // Re-running only failed jobs does not erase an earlier writer. Search
    // every earlier completed attempt, including this run's previous attempt.
    // A fresh selection failure must never hide a partial deployment.
    for (let attempt = latest.run_attempt - Number(isCurrent); attempt >= 1; attempt--) {
      const run = attempt === latest.run_attempt ? latest
        : await api(`${repository}/actions/runs/${latest.id}/attempts/${attempt}`)
      const untrustedSkippedWorkflowRun = !selectedRun && run.event === 'workflow_run' && run.conclusion === 'skipped'
        && (!trustedActor(run.actor, true) || !trustedTrigger(run, true))
      if (untrustedSkippedWorkflowRun) {
        // GitHub fires workflow_run for main pushes by non-deployment bots,
        // and the workflow job `if:` gate skips every job without executing a step. Verify the run
        // envelope and confirm every job in this attempt was skipped with zero steps before moving
        // on; any executed, missing or non-skipped job falls through to checkedRun and fails closed.
        checkedRunScope(run, deployment)
        checkedRunMetadata(run, { successful: false })
        assert.equal(run.run_attempt, attempt, 'pipeline_deployment_attempt_mismatch')
        attemptStart(run)
        const skippedJobs = await pages(api, `actions/runs/${run.id}/attempts/${run.run_attempt}/jobs`, 'jobs')
        if (skippedJobs.length > 0 && skippedJobs.every(item =>
          item.status === 'completed' && item.conclusion === 'skipped' && Array.isArray(item.steps) && item.steps.length === 0)) continue
      }
      checkedRun(run, deployment, { successful: false, automaticDeployment: true })
      assert.equal(run.run_attempt, attempt, 'pipeline_deployment_attempt_mismatch')
      assert.ok(['workflow_run', 'workflow_dispatch'].includes(run.event), 'pipeline_deployment_event_invalid')
      attemptStart(run)
      const jobs = await pages(api, `actions/runs/${run.id}/attempts/${run.run_attempt}/jobs`, 'jobs')
      // A completed stage-all re-bootstraps staging onto a new reviewed
      // hosted-api-staging.json release with fresh unmarked Workers, so older
      // staging pipeline runs no longer describe the live staging baseline.
      // Production is untouched, and pipeline-release.mjs still requires every
      // live staging Worker to have no pipeline marker before allowing bootstrap.
      if (target === 'staging' && !selectedRun && run.event === 'workflow_dispatch') {
        const stageAll = jobs.find(item => item.name === 'deploy-application' && item.status === 'completed'
          && item.conclusion === 'success'
          && item.steps?.some(step => step.name === 'Deploy the reviewed public artifacts and verify the selected phase' && step.conclusion === 'success'))
        if (stageAll) {
          const log = (await api(`${repository}/actions/jobs/${stageAll.id}/logs`, { bytes: true })).toString('utf8')
          const phases = log.split(/\r?\n/).flatMap(line => {
            const match = /\bMIKKA_PUBLIC_DEPLOYMENT_PHASE=(\{.*\})\s*$/.exec(line)
            if (!match) return []
            try { return [JSON.parse(match[1])] } catch { return [] }
          })
          if (phases.length === 1 && phases[0].version === 1 && phases[0].phase === 'stage-all'
              && phases[0].status === 'completed' && phases[0].operator?.runId === String(run.id)
              && phases[0].operator?.runAttempt === String(run.run_attempt)) {
            const interval = deploymentInterval(stageAll.steps.find(step => step.name === 'Deploy the reviewed public artifacts and verify the selected phase'))
            if (found !== undefined && interval.end < foundInterval.start) break
            assert.ok(found === undefined || interval.start > foundInterval.end, 'pipeline_deployment_order_ambiguous')
            found = null
            foundInterval = interval
            break
          }
        }
      }
      const jobName = target === 'production' ? 'pipeline-production' : 'pipeline'
      const job = jobs.find(job => job.name === jobName)
      if (!job || job.conclusion === 'skipped') continue
      assert.equal(job.status, 'completed', 'pipeline_deployment_job_incomplete')
      const applied = job.steps?.find(step => step.name === (target === 'production'
        ? 'Promote and verify the staged service manifest' : 'Deploy and verify staged service manifest'))
      // A failed checkout/selection never acquired a deployment writer. Do not
      // confuse it with a partially applied release that requires rollback.
      if (!applied || applied.conclusion === 'skipped') continue
      // A job cancelled or lost before its Deploy step began leaves that step pending with no times:
      // it never acquired a writer either.
      if (applied.status === 'pending' && applied.started_at == null && applied.completed_at == null) continue
      const interval = deploymentInterval(applied)
      // Earlier attempts of this same run also precede this completed attempt. Only a strictly
      // earlier Deploy interval can avoid reading its archive; run/list order is not evidence.
      if (found !== undefined && interval.end < foundInterval.start) break
      let packet
      try {
        packet = await members(api, run, target === 'production' ? 'deploy-production' : 'deploy-pipeline')
      } catch (error) {
        // GitHub deletes a job's artifacts when that job is re-run, so a re-run of a
        // deployment whose Deploy step ran erases the receipt this gate requires.
        // Still fail closed; only name the cause and the recovery.
        if (selectionError(error) !== 'pipeline_original_artifact_required' || attempt >= latest.run_attempt) throw error
        throw new Error(isCurrent ? 'pipeline_rerun_after_deploy_refused' : 'pipeline_rerun_erased_receipt_requires_recovery')
      }
      const summary = packet.files['pipeline-summary.json']
      if (summary === undefined) {
        // The publisher writes its first receipt and summary after reading every input and resource
        // and before any migration or service write, and prints the summary on any failure that has one.
        // A Deploy step that uploaded no summary and printed none (for example a GitHub read failed while
        // authenticating the candidate) never reached a writer, so it neither blocks nor sets the baseline.
        const log = (await api(`${repository}/actions/jobs/${job.id}/logs`, { bytes: true })).toString('utf8')
        assert.ok(log.includes(`Artifact ${packet.artifact.name}.zip successfully finalized.`)
          && log.includes(`Artifact ID ${packet.artifact.id}`), 'pipeline_summary_upload_evidence_required')
        assert.ok(!log.includes('MIKKA_DEPLOYMENT_PIPELINE='), 'pipeline_deployment_summary_missing')
        continue
      }
      assert.equal(summary?.version, 1, 'pipeline_summary_version_required')
      assert.equal(summary.target, target, 'pipeline_summary_target_mismatch')
      assert.equal(summary?.deployment?.runId, String(run.id), 'pipeline_deployment_summary_run_mismatch')
      assert.equal(summary.deployment.runAttempt, String(run.run_attempt), 'pipeline_deployment_summary_attempt_mismatch')
      const log = (await api(`${repository}/actions/jobs/${job.id}/logs`, { bytes: true })).toString('utf8')
      // Private deployment independently validates all manifests. This also
      // rejects an artifact name supplied by a different job in the same run.
      assert.ok(log.includes(`Artifact ${packet.artifact.name}.zip successfully finalized.`)
        && log.includes(`Artifact ID ${packet.artifact.id}`), 'pipeline_summary_upload_evidence_required')
      // Only the separate preflight can prove rejection before any writer; its
      // failed run has a skipped Deploy step and was handled above. Once this
      // step ran, an admission label cannot hide a possibly partial deployment.
      assert.equal(summary.admission, undefined, 'pipeline_previous_release_requires_recovery')
      assert.notEqual(summary.failedStep, 'migration-identity', 'pipeline_previous_release_requires_recovery')
      // A run that failed before its first migration or service write changed nothing (baselineOrigin),
      // so it neither blocks nor sets the baseline: the baseline is what the writer before it left.
      // Its own previousOrigin is only what its selection believed, which can be stale.
      if (summary.status === 'failed' && preWriteSteps.includes(summary.failedStep) && summary.rollback === undefined) continue
      assert.ok(found === undefined || interval.start > foundInterval.end, 'pipeline_deployment_order_ambiguous')
      found = { run, summary, files: packet.files }
      foundInterval = interval
      break
    }
  }
  if (found !== undefined) return found
  assert.ok(!selectedRun, 'pipeline_requested_release_missing')
  return null
}

const attemptStart = run => {
  const at = Date.parse(run.run_started_at ?? '')
  assert.ok(Number.isFinite(at), 'pipeline_deployment_start_required')
  return at
}

const githubRunTime = value => {
  const at = typeof value === 'string' ? Date.parse(value) : NaN
  if (!Number.isFinite(at)) return NaN
  const iso = new Date(at).toISOString()
  return value === iso || value === iso.replace(/\.000Z$/, 'Z') ? at : NaN
}

const deploymentInterval = step => {
  const start = typeof step.started_at === 'string' ? Date.parse(step.started_at) : NaN
  const end = typeof step.completed_at === 'string' ? Date.parse(step.completed_at) : NaN
  assert.ok(Number.isFinite(start) && Number.isFinite(end) && end >= start, 'pipeline_deployment_interval_required')
  return { start, end }
}

const releaseManifestName = run => `release-manifest-${run.id}-${run.run_attempt}`
const hasReleaseManifest = async (api, run) => (await pages(api, `actions/runs/${run.id}/artifacts`, 'artifacts'))
  .some(artifact => artifact.name === releaseManifestName(run) && !artifact.expired)

/** The latest successful CI build of exactly `commit` that produced a release manifest: its `push` run or a
 * later rebuild with the current overlay pin. A dispatch that built no manifest (the owner's legacy API image
 * publication) is not a build; provenance is checked by `release()`. */
async function latestMainBuild(api, commit) {
  const runs = await pages(api, `actions/workflows/cloudflare-api-image.yml/runs?branch=main&status=success&head_sha=${commit}`, 'workflow_runs')
  for (const candidate of runs) {
    if (candidate.head_sha !== commit || !['push', 'workflow_dispatch'].includes(candidate.event)) continue
    if (await hasReleaseManifest(api, candidate)) return candidate
  }
}

async function mainRelease(api, commit) {
  const run = await latestMainBuild(api, commit)
  assert.ok(run, 'pipeline_main_release_missing')
  const selected = await release(api, run.id, run.run_attempt)
  assert.equal(selected.manifest.sourceCommit, commit, 'pipeline_release_source_mismatch')
  return selected
}

const qualificationSteps = ['Qualify the pinned Cloud Services source', 'Verify the Cloud Services qualification',
  'Publish the qualified Cloud Services artifact', 'Upload the qualification receipt']

function qualificationId(id) {
  if (Number.isSafeInteger(id) && id > 0) return String(id)
  if (typeof id === 'string' && number.test(id)) return id
}

function qualificationName(name) {
  return typeof name === 'string' && name.length > 0 && name === name.trim() && !/[\p{Cc}\p{Cf}]/u.test(name)
}

function qualificationActorId(actor) {
  if (actor && typeof actor === 'object' && !Array.isArray(actor)) return qualificationId(actor.id)
}

function ownerQualification(run) {
  const actor = qualificationActorId(run.actor), trigger = qualificationActorId(run.triggering_actor)
  assert.ok(actor && trigger, 'pipeline_operations_qualification_owner_unproven')
  const owner = actor === trustedActors.owner.id
  // Mixed identities cannot disqualify attempt one on the list. Require the
  // exact attempt to agree on the original actors before using either result.
  if (owner !== (trigger === trustedActors.owner.id)) return undefined
  return owner
}

function qualificationArtifactFor(run, artifacts) {
  const name = `cloud-services-ci-receipt-${run.id}-${run.run_attempt}`
  const matching = artifacts.filter(artifact => artifact?.name === name)
  assert.equal(matching.length, 1, 'pipeline_operations_qualification_original_archive_unproven')
  const [artifact] = matching
  assert.equal(typeof artifact.expired, 'boolean', 'pipeline_operations_qualification_freshness_unproven')
  assert.ok(qualificationId(artifact.id), 'pipeline_artifact_id_required')
  assert.ok(Number.isSafeInteger(artifact.size_in_bytes), 'pipeline_artifact_size_invalid')
  // A retained, positively identified expired artifact is ineligible. A
  // missing artifact or contradictory metadata is not evidence of expiry.
  return checkedArtifactIdentity(run, artifact)
}

function checkedQualificationReceipt(files, run) {
  const code = 'pipeline_operations_qualification_receipt_invalid'
  assert.deepEqual(Object.keys(files), ['receipt.json'], code)
  const packet = files['receipt.json']
  assert.ok(packet?.version === 1 && packet.publication === 'registry-only', code)
  const keys = Object.keys(packet), expected = ['cloudArtifact', 'context', 'publication', 'receipt', 'version']
  assert.ok(keys.length === expected.length && expected.every(key => keys.includes(key)), code)
  // The original receipt keeps its repository name even after an ownership transfer.
  const { repository: receiptRepo, privateSource } = packet.context ?? {}
  assert.ok(officialMikkaRepository(receiptRepo, String(run.repository.id)), code)
  assert.ok(commitSha(privateSource), code)
  const context = {
    provider: 'github-actions', repository: receiptRepo, publicSource: run.head_sha, privateSource,
    branch: 'main', ref: 'refs/heads/main', workflowRef: `${receiptRepo}/${qualification}@refs/heads/main`, workflowSha: run.head_sha,
    runId: String(run.id), runAttempt: String(run.run_attempt), actorId: String(run.actor.id), buildId: `${run.id}-${run.run_attempt}`,
  }
  assert.deepEqual(packet.context, context, code)
  try {
    verifyPublicReceipt(packet.receipt, context)
    verifyPublishedArtifact(packet.cloudArtifact, packet.receipt, context)
  } catch { throw new Error(code) }
  return packet
}

function checkQualificationUpload(log, artifact) {
  const code = 'pipeline_operations_qualification_upload_unproven'
  const prefix = 'Artifact ', finalization = '.zip successfully finalized.', id = ` Artifact ID ${artifact.id}`
  const zipDigest = /(?:^|\s)SHA256 digest of uploaded artifact zip is(?:\s+(.*))?$/
  const uploadPhases = [
    { line: /(?:^|\s)##\[group\]Run actions\/upload-artifact@/ },
    { line: /(?:^|\s)With the provided path, there will be (?<files>[0-9]+ files?) uploaded$/, beforeTransfer: true },
    { line: /(?:^|\s)Beginning upload of artifact content to blob storage$/, beforeTransfer: true },
    { line: /(?:^|\s)Finished uploading artifact content to blob storage!$/ },
  ]
  let digests = [], progress = []
  let selected
  for (const [index, raw] of log.entries()) {
    const line = raw.trimEnd()
    const phase = uploadPhases.findIndex(value => value.line.test(line))
    if (phase !== -1) {
      const files = uploadPhases[phase].line.exec(line).groups?.files
      progress.push({ phase, index, files })
      continue
    }
    const digest = zipDigest.exec(line)
    if (digest) { digests.push({ value: digest[1], index }); continue }
    let start = line.indexOf(prefix)
    while (start > 0 && line[start - 1].trim() !== '') start = line.indexOf(prefix, start + prefix.length)
    const nameStart = start + prefix.length, nameEnd = start < 0 ? -1 : line.indexOf(finalization, nameStart + 1)
    if (nameEnd < 0) continue
    const name = line.slice(nameStart, nameEnd), tail = line.slice(nameEnd + finalization.length)
    if (name === artifact.name || tail === id) {
      // A declared count must agree with the workflow's single receipt.json path.
      assert.ok(selected === undefined && name === artifact.name && tail === id &&
        digests.length === 1 && digests[0].value === artifact.digest.slice(7) &&
        progress.some(step => uploadPhases[step.phase].beforeTransfer) &&
        progress.every((step, order) => (step.files === undefined || step.files === '1 file') &&
          step.index < digests[0].index && (order === 0 || progress[order - 1].phase < step.phase)), code)
      // The digest is printed after transfer, not at the start.
      selected = progress[0].index
    }
    // Never borrow chronology or digest evidence from a different upload.
    digests = []
    progress = []
  }
  assert.ok(selected !== undefined, code)
  return selected
}

function checkedQualificationRunReference(run) {
  assert.ok(run && typeof run === 'object' && !Array.isArray(run), 'pipeline_operations_qualification_attempt_unproven')
  const mainPath = `${qualification}@main`
  // GitHub attempt metadata can include an @main suffix. The shared scope
  // check still independently binds the exact workflow, repository and branch.
  checkedRunScope(run, run.path === mainPath ? mainPath : qualification)
  checkedRunReference(run)
  assert.equal(run.event, 'workflow_dispatch', 'pipeline_run_event_mismatch')
  return run
}

const unsuccessfulQualification = new Set(['action_required', 'cancelled', 'failure', 'neutral', 'skipped', 'stale', 'startup_failure', 'timed_out'])
const unsettledQualification = new Set(['in_progress', 'queued', 'requested', 'waiting', 'pending'])

function originalQualificationSucceeded(run) {
  if (run.status === 'completed') {
    if (run.conclusion === 'success') return true
    if (unsuccessfulQualification.has(run.conclusion)) return false
  }
  if (unsettledQualification.has(run.status) && run.conclusion === null)
    throw new Error('pipeline_operations_qualification_original_unsettled')
  throw new Error('pipeline_operations_qualification_original_outcome_unproven')
}

async function originalQualificationRun(api, listed) {
  const attempt = `actions/runs/${listed.id}/attempts/${qualificationFirstAttempt}`
  const run = checkedQualificationRunReference(await api(`${repository}/${attempt}`))
  for (const field of ['id', 'run_number', 'head_sha'])
    assert.equal(run[field], listed[field], 'pipeline_operations_qualification_attempt_mismatch')
  assert.equal(run.run_attempt, qualificationFirstAttempt, 'pipeline_operations_qualification_attempt_mismatch')
  // GitHub retains the original actor across reruns; the triggering actor is
  // attempt-specific and only the first attempt may prove this qualification.
  const listedActor = qualificationActorId(listed.actor)
  const originalActor = qualificationActorId(run.actor)
  assert.ok(listedActor && originalActor, 'pipeline_operations_qualification_owner_unproven')
  assert.equal(originalActor, listedActor, 'pipeline_operations_qualification_attempt_mismatch')
  if (listed.run_attempt === qualificationFirstAttempt) {
    const trigger = qualificationActorId(run.triggering_actor)
    assert.ok(trigger, 'pipeline_operations_qualification_owner_unproven')
    assert.equal(trigger, qualificationActorId(listed.triggering_actor), 'pipeline_operations_qualification_owner_required')
    // Only a listed terminal original makes an immutable outcome claim.
    if (listed.status === 'completed')
      assert.ok(run.status === 'completed' && run.conclusion === listed.conclusion,
        'pipeline_operations_qualification_original_outcome_unproven')
  }
  return run
}

async function verifiedQualificationSource(api, run, artifact) {
  const attempt = `actions/runs/${run.id}/attempts/${run.run_attempt}`
  const jobs = (await pages(api, `${attempt}/jobs`, 'jobs', { completeQualification: true })).filter(job => job.name === 'qualify')
  assert.equal(jobs.length, 1, 'pipeline_operations_qualification_job_required')
  const [job] = jobs
  assert.ok(qualificationId(job.id) && job.run_id === run.id && job.run_attempt === run.run_attempt &&
    job.head_sha === run.head_sha && job.status === 'completed' && job.conclusion === 'success',
  'pipeline_operations_qualification_job_required')
  const steps = job.steps
  assert.ok(Array.isArray(steps) && steps.every(step => qualificationName(step?.name)),
    'pipeline_operations_qualification_job_required')
  let previous = -1
  for (const name of qualificationSteps) {
    const index = steps.findIndex(step => step?.name === name)
    assert.ok(index > previous && steps[index].status === 'completed' && steps[index].conclusion === 'success' &&
      steps.filter(step => step?.name === name).length === 1, 'pipeline_operations_qualification_job_required')
    previous = index
  }
  const log = (await api(`${repository}/actions/jobs/${job.id}/logs`, { bytes: true })).toString('utf8').split(/\r?\n/)
  const uploadStart = checkQualificationUpload(log, artifact)
  const marker = 'MIKKA_GITHUB_CLOUD_CI_RECEIPT='
  const original = log.flatMap((line, index) => /(?:^|\s)MIKKA_GITHUB_CLOUD_CI_RECEIPT=/.test(line) ? [index] : [])
  assert.ok(original.length === 1 && original[0] < uploadStart, 'pipeline_operations_qualification_log_mismatch')
  const receiptLine = log[original[0]]
  let logged
  try { logged = JSON.parse(receiptLine.slice(receiptLine.indexOf(marker) + marker.length)) }
  catch { throw new Error('pipeline_operations_qualification_log_mismatch') }
  if (artifact.expired) {
    // GitHub cannot return expired archive bytes. Its metadata can only
    // disqualify this candidate after the retained exact original job proves
    // what it uploaded and binds the receipt to the original attempt/source.
    checkedQualificationReceipt({ 'receipt.json': logged }, run)
  } else {
    const bytes = await api(`${repository}/actions/artifacts/${artifact.id}/zip`, { bytes: true })
    const packet = checkedQualificationReceipt(readArtifactMembers(bytes, artifact), run)
    assert.deepEqual(logged, packet, 'pipeline_operations_qualification_log_mismatch')
  }
  return logged.context.privateSource
}

async function qualificationOnOperationsMain(api, qualified, operations) {
  const code = 'pipeline_operations_qualification_ancestry_unproven'
  assert.ok(commitSha(qualified) && commitSha(operations), code)
  if (qualified === operations) return true
  let comparison
  // Do not print a comparison URL or the qualification's private-source metadata on error.
  try { comparison = await api(`alexj11324/mikka-cloud/compare/${qualified}...${operations}?per_page=1`) }
  catch { throw new Error(code) }
  const { status, ahead_by: ahead, behind_by: behind, base_commit: base, merge_base_commit: mergeBase } = comparison ?? {}
  const fork = mergeBase?.sha
  assert.ok(commitSha(base?.sha) && base.sha === qualified && commitSha(fork) && Number.isSafeInteger(ahead) && Number.isSafeInteger(behind), code)
  if (status === 'ahead' && fork === qualified && ahead > 0 && behind === 0) return true
  // Only a positively established negative lineage permits looking at an older original.
  if (status === 'behind' && fork === operations && ahead === 0 && behind > 0) return false
  if (status === 'diverged' && fork !== qualified && fork !== operations && ahead > 0 && behind > 0) return false
  throw new Error(code)
}

async function qualificationOrigin(api, operations) {
  assert.ok(commitSha(operations), 'pipeline_operations_sha_required')
  // The dispatch event is immutable; unlike it, the status filter would act
  // on the latest attempt rather than the original.
  const runs = await pages(api, 'actions/workflows/cloud-services-ci.yml/runs?branch=main&event=workflow_dispatch', 'workflow_runs', { completeQualification: true })
  // A branch-filtered GitHub search is capped at 1000 rows; a capped history is not proved complete.
  assert.ok(runs.length < 1000, 'pipeline_operations_qualification_inventory_unproven')
  const ranks = new Set()
  for (const run of runs) {
    checkedQualificationRunReference(run)
    assert.ok(qualificationId(run.id) && Number.isSafeInteger(run.run_attempt) && run.run_attempt >= qualificationFirstAttempt,
      'pipeline_operations_qualification_attempt_unproven')
    assert.ok(Number.isSafeInteger(run.run_number) && run.run_number > 0 && !ranks.has(run.run_number),
      'pipeline_operations_qualification_rank_unproven')
    ranks.add(run.run_number)
  }
  // A workflow run number is stable across reruns. Neither page order nor a
  // rerun's update time proves which owner-original qualification is newest.
  for (const listed of runs.sort((a, b) => b.run_number - a.run_number)) {
    const listedOriginal = listed.run_attempt === qualificationFirstAttempt
    if (listedOriginal && ownerQualification(listed) === false) continue
    const run = await originalQualificationRun(api, listed)
    const owner = ownerQualification(run)
    assert.notEqual(owner, undefined, 'pipeline_operations_qualification_owner_required')
    if (!owner) {
      assert.ok(!listedOriginal, 'pipeline_operations_qualification_owner_required')
      continue
    }
    if (!originalQualificationSucceeded(run)) continue
    const artifacts = await pages(api, `actions/runs/${run.id}/artifacts`, 'artifacts', { completeQualification: true })
    const artifact = qualificationArtifactFor(run, artifacts)
    const qualified = await verifiedQualificationSource(api, run, artifact)
    if (artifact.expired) continue
    if (await qualificationOnOperationsMain(api, qualified, operations))
      return { runId: String(run.id), runAttempt: String(run.run_attempt), artifactId: String(artifact.id) }
  }
  throw new Error('pipeline_operations_qualification_required')
}

/** Selection is read-only. The private publisher rechecks source ancestry,
 * original jobs, upload logs, archive bytes and member digests before writers. */
export async function selectPipeline({ env = process.env, api = github } = {}) {
  assert.ok(actionsMikkaRepository(env), 'pipeline_repository_scope')
  assert.equal(env.GITHUB_REF, 'refs/heads/main', 'pipeline_main_ref_required')
  if (env.GITHUB_EVENT_NAME === 'workflow_run') assert.ok(trustedActor({ id: env.GITHUB_ACTOR_ID, login: env.GITHUB_ACTOR }, true)
    || (isRebuildDispatcher({ id: env.GITHUB_ACTOR_ID, login: env.GITHUB_ACTOR })
      && rebuildDispatchers().some(entry => entry.login === env.GITHUB_TRIGGERING_ACTOR)), 'pipeline_actor_untrusted')
  const report = resolve(env.RUNNER_TEMP, 'deploy-pipeline')
  await mkdir(report, { recursive: true, mode: 0o700 })
  let selected, previous, rollback
  if (env.GITHUB_EVENT_NAME === 'workflow_run') {
    const event = JSON.parse(await readFile(env.GITHUB_EVENT_PATH, 'utf8'))
    // The owner's legacy API image publication is a dispatch of the same workflow that builds no release.
    if (event.workflow_run?.event === 'workflow_dispatch' && !(await hasReleaseManifest(api, event.workflow_run)))
      return { status: 'not-a-release', source: event.workflow_run.head_sha }
    selected = await release(api, event.workflow_run?.id, event.workflow_run?.run_attempt)
    const main = await api(`${repository}/git/ref/heads/main`)
    if (selectAutomaticCandidate(event, selected.run, main.object?.sha) === 'superseded') return { status: 'superseded', source: selected.manifest.sourceCommit }
  } else {
    assert.equal(env.GITHUB_EVENT_NAME, 'workflow_dispatch', 'pipeline_dispatch_event_required')
    assert.ok(['pipeline-stage', 'pipeline-rollback'].includes(env.MIKKA_DEPLOYMENT_PHASE), 'pipeline_deployment_phase_invalid')
    // The job `if` admits only committed promoters; check the same list here before any read.
    const committed = committedPromoters()
    assert.ok(isPromoter({ promoters: committed }, { id: env.GITHUB_ACTOR_ID, login: env.GITHUB_ACTOR })
      && committed.some(entry => entry.login === env.GITHUB_TRIGGERING_ACTOR), 'pipeline_actor_untrusted')
    if (env.MIKKA_DEPLOYMENT_PHASE === 'pipeline-rollback') {
      assert.match(env.INPUT_PIPELINE_RUN ?? '', number, 'pipeline_rollback_run_required')
      rollback = await priorDeployment(api, env.GITHUB_RUN_ID, env.INPUT_PIPELINE_RUN)
      selected = await historicalRelease(api, rollback.summary.origin.runId, rollback.summary.origin.runAttempt)
      if (rollback.summary.previousOrigin) previous = await historicalRelease(api, rollback.summary.previousOrigin.runId, rollback.summary.previousOrigin.runAttempt)
    } else if (env.INPUT_RELEASE_RUN) selected = await release(api, env.INPUT_RELEASE_RUN)
    else {
      // A dispatched pipeline-stage without release_run stages exactly what the automatic run would:
      // the CI build of the main commit this run was dispatched at, while that commit is still main.
      assert.match(env.GITHUB_SHA ?? '', sha, 'pipeline_main_sha_required')
      const main = await api(`${repository}/git/ref/heads/main`)
      assert.match(main.object?.sha ?? '', sha, 'pipeline_main_sha_required')
      if (main.object.sha !== env.GITHUB_SHA) return { status: 'superseded', source: env.GITHUB_SHA }
      selected = await mainRelease(api, env.GITHUB_SHA)
    }
  }
  if (!rollback) {
    const prior = await priorDeployment(api, env.GITHUB_RUN_ID)
    const origin = prior && baselineOrigin(prior.summary)
    if (origin) previous = await historicalRelease(api, origin.runId, origin.runAttempt)
  }
  const cloud = await api('alexj11324/mikka-cloud/git/ref/heads/main')
  assert.match(cloud.object?.sha ?? '', sha, 'pipeline_operations_sha_required')
  if (env.INPUT_CLOUD_SOURCE) assert.equal(env.INPUT_CLOUD_SOURCE, cloud.object.sha, 'pipeline_operations_source_must_be_current_main')
  const ops = await qualificationOrigin(api, cloud.object.sha)
  const manifestPath = resolve(report, 'release-manifest.json')
  await writeFile(manifestPath, JSON.stringify(selected.manifest, null, 2) + '\n', { mode: 0o600 })
  const variables = { MIKKA_RELEASE_MANIFEST: manifestPath, MIKKA_RELEASE_RUN_ID: selected.origin.runId,
    MIKKA_RELEASE_RUN_ATTEMPT: selected.origin.runAttempt, MIKKA_RELEASE_ARTIFACT_ID: selected.origin.artifactId,
    MIKKA_CF_OPERATIONS_SHA: cloud.object.sha, MIKKA_CLOUD_SOURCE_SHA: cloud.object.sha,
    MIKKA_OPERATIONS_CI_RUN_ID: ops.runId, MIKKA_OPERATIONS_CI_RUN_ATTEMPT: ops.runAttempt,
    MIKKA_OPERATIONS_CI_ARTIFACT_ID: ops.artifactId, MIKKA_PIPELINE_TARGET: 'staging',
    MIKKA_PIPELINE_RECEIPT: resolve(env.RUNNER_TEMP, 'deploy-pipeline-private.json'),
    MIKKA_PIPELINE_SUMMARY: resolve(report, 'pipeline-summary.json') }
  if (previous) {
    variables.MIKKA_PREVIOUS_MANIFEST = resolve(report, 'previous-manifest.json')
    await writeFile(variables.MIKKA_PREVIOUS_MANIFEST, JSON.stringify(previous.manifest, null, 2) + '\n', { mode: 0o600 })
    for (const [key, value] of Object.entries(previous.origin)) variables['MIKKA_PREVIOUS_RELEASE_' + { runId: 'RUN_ID', runAttempt: 'RUN_ATTEMPT', artifactId: 'ARTIFACT_ID' }[key]] = value
  }
  if (rollback) {
    variables.MIKKA_ROLLBACK_RECEIPT = resolve(env.RUNNER_TEMP, 'deploy-pipeline-rollback.json')
    await writeFile(variables.MIKKA_ROLLBACK_RECEIPT, JSON.stringify(rollback.summary) + '\n', { mode: 0o600 })
  }
  for (const value of Object.values(variables)) assert.ok(!/[\r\n]/.test(value), 'pipeline_env_value_invalid')
  await appendFile(env.GITHUB_ENV, Object.entries(variables).map(([key, value]) => `${key}=${value}\n`).join(''))
  // One-button release (decision 2026-12-01-1500): the staging job's production switch also opens for a promoter's
  // `Release main to production` rebuild. The production job re-checks it against the private promoters.
  const intent = env.GITHUB_EVENT_NAME === 'workflow_run' && productionReleaseRun(selected.run) ? 'production' : 'staging'
  const output = { status: 'selected', source: selected.manifest.sourceCommit, operations: cloud.object.sha, report,
    releaseRun: selected.origin.runId, releaseAttempt: selected.origin.runAttempt, releaseArtifact: selected.origin.artifactId,
    'release-intent': intent }
  return output
}

const forbiddenDispatchers = new Set([trustedActors.mergeQueue.id, trustedActors.mergify.id, '41898282'])

/** A manual promotion: a listed promoter (the owner or an agent, policy `promoters`) dispatches
 * `pipeline-promote` naming a completed staging run (merge-triggered, or a promoter's dispatched
 * `pipeline-stage` of main HEAD) and the exact commit it staged.
 * Evidence, not identity, decides: this run must be the reviewed main workflow, both its actor and
 * whoever started this attempt must be promoters on current private main, and the staged run, the
 * manifest, the no-downgrade rule and every required production check must hold. All of this runs
 * before any deployment credential is read; only the read-only private source token is used. */
const daemonFloorPath = 'packages/protocol/src/device.ts'
const plainVersion = /^(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})$/
const versionAtLeast = (version, floor) => {
  const [a, b] = [version, floor].map(value => plainVersion.exec(value ?? '')?.slice(1).map(Number))
  if (!a || !b) return false
  for (let index = 0; index < 3; index++) if (a[index] !== b[index]) return a[index] > b[index]
  return true
}

export async function npmLatestDaemon(fetchImpl = fetch) {
  try {
    const response = await fetchImpl('https://registry.npmjs.org/@aspectlylabs%2fmikka/latest', { signal: AbortSignal.timeout(15_000) })
    if (!response.ok) return undefined
    return (await response.json())?.version
  } catch { return undefined }
}

/** A candidate that raises MIN_DAEMON_VERSION above npm `latest` would refuse every installed daemon:
 * move `latest` first (publish-daemon.yml promotion), then promote production. */
async function daemonFloorReached(api, sourceCommit, npmLatest) {
  const file = await api(`${repository}/contents/${daemonFloorPath}?ref=${sourceCommit}`)
  const text = file?.encoding === 'base64' ? Buffer.from(String(file.content ?? ''), 'base64').toString('utf8') : ''
  // Only a real declaration at the start of a line counts; a commented-out or quoted copy does not.
  let floor = /^export const MIN_DAEMON_VERSION = '([0-9.]+)'$/m.exec(text)?.[1]
  if (!floor && /^export const MIN_DAEMON_VERSION = minDaemonVersion$/m.test(text)
      && /import\s*\{[^}]*\bMIN_DAEMON_VERSION\s+as\s+minDaemonVersion\b[^}]*\}\s*from\s*['"]\.\/version-constants\.mjs['"]/.test(text)) {
    const constantsPath = 'packages/protocol/src/version-constants.mjs'
    const constantsFile = await api(`${repository}/contents/${constantsPath}?ref=${sourceCommit}`)
    const constantsText = constantsFile?.encoding === 'base64' ? Buffer.from(String(constantsFile.content ?? ''), 'base64').toString('utf8') : ''
    floor = /^export const MIN_DAEMON_VERSION = '([0-9.]+)'$/m.exec(constantsText)?.[1]
  }
  assert.match(floor ?? '', plainVersion, 'pipeline_daemon_floor_unreadable')
  const latest = await npmLatest()
  // An unreadable registry (npmLatestDaemon returns undefined) refuses exactly like a version behind the floor.
  if (!versionAtLeast(latest, floor)) throw new Error('pipeline_daemon_latest_behind',
    { cause: new Error(latest === undefined ? 'npm:latestUnreadable' : 'npm:latestBehind') })
}

/** The private release policy at one operations commit, fully validated; anything else is unreadable. */
async function readProductionPolicy(api, operations) {
  return checkedReleasePolicy(policyFromContents(await api(`alexj11324/mikka-cloud/contents/${POLICY_PATH}?ref=${operations}`)).policy)
}

async function manualStage(api, env) {
  assert.match(env.INPUT_PIPELINE_RUN ?? '', number, 'pipeline_promotion_stage_run_required')
  assert.match(env.INPUT_PROMOTE_SOURCE ?? '', sha, 'pipeline_promotion_source_required')
  assert.notEqual(env.INPUT_PIPELINE_RUN, env.GITHUB_RUN_ID, 'pipeline_promotion_stage_run_required')
  const { operations, policy } = await promoterDispatch(api, env, 'pipeline-promote')
  const stageRecord = await api(`${repository}/actions/runs/${env.INPUT_PIPELINE_RUN}`)
  assert.ok(['workflow_run', 'workflow_dispatch'].includes(stageRecord?.event), 'pipeline_run_event_mismatch')
  const run = checkedRun(stageRecord, deployment, { automaticDeployment: true })
  // Provenance is the main commit and its CI build, not the trigger: a merge-triggered run, or a
  // pipeline-stage a promoter dispatched on main (its `pipeline` job runs only for pipeline-stage or
  // pipeline-rollback; a rollback is refused below and stage-all never runs that job).
  const dispatched = run.event === 'workflow_dispatch'
  if (dispatched) assert.ok(isPromoter(policy, run.actor) && isPromoter(policy, run.triggering_actor), 'pipeline_run_actor_untrusted')
  assert.equal(String(run.id), env.INPUT_PIPELINE_RUN, 'pipeline_promotion_stage_run_mismatch')
  const jobs = await pages(api, `actions/runs/${run.id}/attempts/${run.run_attempt}/jobs`, 'jobs')
  const staged = jobs.filter(job => job.name === 'pipeline')
  const succeeded = name => staged[0]?.steps?.some(step => step.name === name && step.status === 'completed' && step.conclusion === 'success')
  assert.ok(staged.length === 1 && staged[0].status === 'completed' && staged[0].conclusion === 'success'
    && succeeded('Deploy and verify staged service manifest') && succeeded('Upload pipeline receipts'), 'pipeline_stage_incomplete')
  if (dispatched) {
    // Positive proof of the phase: GitHub prints the job env in every step header of the job log,
    // and pipeline-stage and pipeline-rollback run the same job. Every header must say pipeline-stage.
    const log = (await api(`${repository}/actions/jobs/${staged[0].id}/logs`, { bytes: true })).toString('utf8')
    const phases = [...log.matchAll(/^\S+\s+MIKKA_DEPLOYMENT_PHASE: (\S*)\s*$/gm)].map(match => match[1])
    assert.ok(phases.length > 0 && phases.every(phase => phase === 'pipeline-stage'), 'pipeline_stage_phase_unproven')
  }
  const stage = await members(api, run, 'deploy-pipeline')
  const summary = stage.files['pipeline-summary.json']
  assert.equal(summary?.version, 1, 'pipeline_summary_version_required')
  assert.equal(summary.target, 'staging', 'pipeline_stage_target_mismatch')
  assert.equal(summary.status, 'passed', 'pipeline_stage_incomplete')
  assert.equal(summary.rollback, undefined, 'pipeline_stage_rollback_rejected')
  assert.equal(summary.verification?.status, 'pass', 'pipeline_summary_verification_required')
  // A staging failure rehearsal is never a candidate, whatever its verification says.
  assert.equal(summary.verification.failureDrill, undefined, 'pipeline_stage_failure_drill_rejected')
  assert.equal(summary.deployment?.runId, String(run.id), 'pipeline_deployment_summary_run_mismatch')
  assert.equal(summary.deployment.runAttempt, String(run.run_attempt), 'pipeline_deployment_summary_attempt_mismatch')
  assert.ok(['push', 'workflow_dispatch'].includes(summary.origin?.event), 'pipeline_promotion_release_mismatch')
  const selected = await release(api, summary.origin.runId, summary.origin.runAttempt)
  assert.equal(selected.origin.artifactId, String(summary.origin.artifactId), 'pipeline_promotion_release_mismatch')
  assert.equal(selected.manifest.sourceCommit, env.INPUT_PROMOTE_SOURCE, 'pipeline_promotion_source_mismatch')
  // A dispatched stage must have staged the CI build of the main commit it was dispatched at
  // (the selector stages nothing once main moves on);
  if (dispatched) {
    assert.equal(selected.manifest.sourceCommit, run.head_sha, 'pipeline_promotion_stage_not_main_head')
    // and exactly the build the selector takes for that commit (its latest successful trusted CI build),
    // so a release_run replay of any other build of the same commit is not promotable either.
    const build = await latestMainBuild(api, run.head_sha)
    assert.ok(build && String(build.id) === String(summary.origin.runId) && String(build.run_attempt) === String(summary.origin.runAttempt),
      'pipeline_promotion_stage_not_main_head')
  }
  // The candidate must still be what staging serves: a later staging run or rollback replaces it.
  const latestStaging = await priorDeployment(api, env.GITHUB_RUN_ID, undefined, 'staging')
  assert.ok(latestStaging && String(latestStaging.run.id) === String(run.id) && String(latestStaging.run.run_attempt) === String(run.run_attempt)
    && latestStaging.summary?.rollback === undefined && latestStaging.summary?.status === 'passed', 'pipeline_stage_not_current')
  return { selected, stage, stageRun: run, operations, policy }
}

/** Production consumes a completed staging artifact with its own serving baseline. It never
 * silently uses the staging baseline. An automatic run promotes the staging result of this same
 * run, and only while the private policy's `autoProduction` is true at the operations commit it
 * deploys (the workflow skips it otherwise, and this re-reads it); a manual dispatch by a listed
 * promoter promotes the named staging run instead. Either way the policy's production
 * `requiredChecks` must pass on the candidate's source commit before anything is exported.
 *
 * An automatic run whose candidate is merely not ready yet (a required check run with no success
 * yet, or npm `latest` below or unreadable against its daemon floor) returns `not-ready` instead of
 * failing: nothing has been written, production is skipped, the step summary says why and how to
 * recover, and the run still concludes successfully so a promoter can later dispatch
 * `pipeline-promote` for this exact staging run, which re-runs every gate. */
export async function selectPromotion({ env = process.env, api = github, npmLatest = npmLatestDaemon } = {}) {
  assert.ok(actionsMikkaRepository(env), 'pipeline_repository_scope')
  assert.equal(env.GITHUB_REF, 'refs/heads/main', 'pipeline_main_ref_required')
  const manual = env.GITHUB_EVENT_NAME === 'workflow_dispatch'
  if (!manual) assert.equal(env.GITHUB_EVENT_NAME, 'workflow_run', 'pipeline_workflow_run_event_required')
  if (!manual) {
    const actor = { id: env.GITHUB_ACTOR_ID, login: env.GITHUB_ACTOR }
    assert.ok((trustedActor(actor, true) && actor.id !== trustedActors.mergify.id)
      || (isRebuildDispatcher(actor) && !isReleaseBot(actor) && env.GITHUB_TRIGGERING_ACTOR !== RELEASE_BOT.login
        && rebuildDispatchers().some(entry => entry.login === env.GITHUB_TRIGGERING_ACTOR)), 'pipeline_actor_untrusted')
  }
  for (const key of ['GITHUB_RUN_ID', 'GITHUB_RUN_ATTEMPT', ...(manual ? [] : ['INPUT_STAGE_ARTIFACT'])])
    assert.match(env[key] ?? '', number, 'pipeline_promotion_input_required')
  if (manual && env.MIKKA_DEPLOYMENT_PHASE === 'pipeline-recover-production') return selectRecovery(api, env)
  if (!manual) assert.match(env.INPUT_OPERATIONS_SOURCE ?? '', sha, 'pipeline_operations_source_required')
  let selected, stage, stageRun, operations, policy
  if (manual) ({ selected, stage, stageRun, operations, policy } = await manualStage(api, env))
  else {
    const event = JSON.parse(await readFile(env.GITHUB_EVENT_PATH, 'utf8'))
    selected = await release(api, event.workflow_run?.id, event.workflow_run?.run_attempt)
    assert.notEqual(String(selected.run.actor?.id), trustedActors.mergify.id, 'pipeline_actor_untrusted')
    assert.ok(!isReleaseBot(selected.run.actor) && !isReleaseBot(selected.run.triggering_actor), 'pipeline_actor_untrusted')
    stageRun = await api(`${repository}/actions/runs/${env.GITHUB_RUN_ID}/attempts/${env.GITHUB_RUN_ATTEMPT}`)
    assert.ok(String(stageRun.id) === env.GITHUB_RUN_ID && String(stageRun.run_attempt) === env.GITHUB_RUN_ATTEMPT, 'pipeline_stage_run_mismatch')
    stage = await members(api, stageRun, 'deploy-pipeline')
    assert.equal(String(stage.artifact.id), env.INPUT_STAGE_ARTIFACT, 'pipeline_stage_artifact_mismatch')
    operations = env.INPUT_OPERATIONS_SOURCE
    // The same file the staging job's switch read, at the operations commit this run deploys.
    try { policy = await readProductionPolicy(api, operations) } catch (cause) { throw new Error('pipeline_policy_unreadable', { cause }) }
    // A promoter's one-button release (decision 2026-12-01-1500) stands in for the switch, checked against the
    // private promoters at this operations commit; every gate below still applies.
    assert.ok(policy.autoProduction === true || productionReleaseRun(selected.run, policy.promoters), 'pipeline_auto_production_disabled')
  }
  assert.deepEqual(stage.files['release-manifest.json'], selected.manifest, 'pipeline_stage_manifest_mismatch')
  assert.equal(stage.files['pipeline-summary.json']?.status, 'passed', 'pipeline_stage_incomplete')
  assert.equal(stage.files['pipeline-summary.json'].target, 'staging', 'pipeline_stage_target_mismatch')
  assert.equal(stage.files['pipeline-summary.json'].rollback, undefined, 'pipeline_stage_rollback_rejected')
  try {
    // Every promotion, automatic or manual: npm latest must already satisfy the candidate's daemon floor,
    await daemonFloorReached(api, selected.manifest.sourceCommit, npmLatest)
    // and the policy's production evidence must pass on the exact commit.
    try {
      await runReleaseChecks('production', { checks: policy.requiredChecks.production, sourceCommit: selected.manifest.sourceCommit,
        read: path => api(`${repository}/${path}`), builtin: {} })
    } catch (cause) { throw new Error('pipeline_required_check_failed', { cause }) }
  } catch (error) {
    if (manual || !notReady(error)) throw error
    const output = { status: 'not-ready', source: selected.manifest.sourceCommit, reason: selectionError(error),
      detail: refusalDetail(error), check: /^[a-z0-9][a-z0-9-]{0,63}$/.test(error.cause?.check ?? '') ? error.cause.check : '' }
    if (env.GITHUB_STEP_SUMMARY) await appendFile(env.GITHUB_STEP_SUMMARY, notReadySummary(output, env.GITHUB_RUN_ID))
    return output
  }
  const prior = await priorDeployment(api, env.GITHUB_RUN_ID, undefined, 'production')
  const previousOrigin = prior && baselineOrigin(prior.summary, 'production')
  const previous = previousOrigin && await historicalRelease(api, previousOrigin.runId, previousOrigin.runAttempt)
  // A hand-picked candidate never moves production backwards: it must contain what production serves.
  if (manual && previous) {
    const compared = await api(`${repository}/compare/${previous.manifest.sourceCommit}...${selected.manifest.sourceCommit}`)
    assert.ok(['identical', 'ahead'].includes(compared?.status), 'pipeline_promotion_downgrade_rejected')
  }
  const qualification = await qualificationOrigin(api, operations)
  const report = resolve(env.RUNNER_TEMP, 'deploy-production')
  await mkdir(report, { recursive: true, mode: 0o700 })
  const variables = { MIKKA_RELEASE_MANIFEST: resolve(report, 'release-manifest.json'),
    MIKKA_RELEASE_RUN_ID: selected.origin.runId, MIKKA_RELEASE_RUN_ATTEMPT: selected.origin.runAttempt,
    MIKKA_RELEASE_ARTIFACT_ID: selected.origin.artifactId,
    MIKKA_CF_OPERATIONS_SHA: operations, MIKKA_CLOUD_SOURCE_SHA: operations,
    MIKKA_OPERATIONS_CI_RUN_ID: qualification.runId, MIKKA_OPERATIONS_CI_RUN_ATTEMPT: qualification.runAttempt,
    MIKKA_OPERATIONS_CI_ARTIFACT_ID: qualification.artifactId, MIKKA_PIPELINE_TARGET: 'production',
    MIKKA_STAGE_RUN_ID: String(stageRun.id), MIKKA_STAGE_RUN_ATTEMPT: String(stageRun.run_attempt),
    MIKKA_STAGE_ARTIFACT_ID: String(stage.artifact.id),
    MIKKA_PIPELINE_RECEIPT: resolve(env.RUNNER_TEMP, 'deploy-production-private.json'),
    MIKKA_PIPELINE_SUMMARY: resolve(report, 'pipeline-summary.json') }
  await writeFile(variables.MIKKA_RELEASE_MANIFEST, JSON.stringify(selected.manifest, null, 2) + '\n', { mode: 0o600 })
  if (previous) {
    variables.MIKKA_PRODUCTION_MANIFEST = resolve(report, 'previous-manifest.json')
    await writeFile(variables.MIKKA_PRODUCTION_MANIFEST, JSON.stringify(previous.manifest, null, 2) + '\n', { mode: 0o600 })
    for (const [key, value] of Object.entries(previous.origin)) variables['MIKKA_PRODUCTION_RELEASE_' + { runId: 'RUN_ID', runAttempt: 'RUN_ATTEMPT', artifactId: 'ARTIFACT_ID' }[key]] = value
  }
  for (const value of Object.values(variables)) assert.ok(!/[\r\n]/.test(value), 'pipeline_env_value_invalid')
  await appendFile(env.GITHUB_ENV, Object.entries(variables).map(([key, value]) => `${key}=${value}\n`).join(''))
  return { status: 'selected', source: selected.manifest.sourceCommit, operations, report }
}

/** The gate every promoter dispatch of the production job passes before reading evidence: never merge or
 * Actions automation, main's own workflow file at the dispatched commit, this exact run attempt, and both
 * its actor and whoever started this attempt listed as promoters on current private main. */
async function promoterDispatch(api, env, phase) {
  assert.equal(env.MIKKA_DEPLOYMENT_PHASE, phase, 'pipeline_deployment_phase_invalid')
  // Merge and Actions automation never promote or recover, whatever the list says.
  assert.ok(!forbiddenDispatchers.has(String(env.GITHUB_ACTOR_ID)), 'pipeline_actor_untrusted')
  // The running workflow is main's own file at the dispatched main commit, not a branch edit.
  assert.equal(env.GITHUB_WORKFLOW_REF, `${env.GITHUB_REPOSITORY}/${deployment}@refs/heads/main`, 'pipeline_workflow_ref_required')
  assert.equal(env.GITHUB_WORKFLOW_SHA, env.GITHUB_SHA, 'pipeline_workflow_ref_required')
  const current = await api(`${repository}/actions/runs/${env.GITHUB_RUN_ID}/attempts/${env.GITHUB_RUN_ATTEMPT}`)
  assert.ok(current?.path === deployment && current.event === 'workflow_dispatch' && current.head_branch === 'main'
    && current.head_sha === env.GITHUB_SHA && String(current.id) === env.GITHUB_RUN_ID
    && String(current.run_attempt) === env.GITHUB_RUN_ATTEMPT && String(current.actor?.id) === String(env.GITHUB_ACTOR_ID)
    && current.actor?.login === env.GITHUB_ACTOR && current.triggering_actor?.login === env.GITHUB_TRIGGERING_ACTOR,
  'pipeline_run_identity_mismatch')
  const cloud = await api('alexj11324/mikka-cloud/git/ref/heads/main')
  assert.match(cloud.object?.sha ?? '', sha, 'pipeline_operations_sha_required')
  if (env.INPUT_CLOUD_SOURCE) assert.equal(env.INPUT_CLOUD_SOURCE, cloud.object.sha, 'pipeline_operations_source_must_be_current_main')
  let policy
  try {
    policy = await readProductionPolicy(api, cloud.object.sha)
    requirePromoters(policy, { actor: current.actor, triggeringActor: current.triggering_actor })
    requireCommittedPromoters(policy)
  } catch (cause) {
    const code = /^releasePolicy:(actorNotPromoter|triggeringActorNotPromoter|noPromoters)$/.test(cause?.message) ? 'pipeline_actor_not_promoter'
      : cause?.message === 'releasePolicy:promotersDiverged' ? 'pipeline_promoters_diverged' : 'pipeline_policy_unreadable'
    throw new Error(code, { cause })
  }
  return { operations: cloud.object.sha, policy }
}

/** Production recovery (`pipeline-recover-production`, a promoter dispatch naming `pipeline_run`): a production
 * promotion that failed, restored every service it had planned, and whose restored-baseline check then failed
 * leaves `rollback.status: failed`, which baselineOrigin refuses until recovered. So does a promotion that failed
 * at `migrations`: it may have committed migrations but deployed no service, so it has no rollback to pass — including
 * a migration-only release whose `changedServices` is empty. The named run must still be
 * the latest production writer and its summary must show exactly that. The private publisher writes nothing:
 * it requires production to serve the baseline manifest, re-runs the same baseline verification, and only then
 * uploads a new `deploy-production` summary with `rollback.status: passed` (baselineOrigin's recovered case).
 * A failed recovery keeps the restored list and stays the latest writer, so it can itself be named again. */
async function selectRecovery(api, env) {
  const { operations } = await promoterDispatch(api, env, 'pipeline-recover-production')
  assert.match(env.INPUT_PIPELINE_RUN ?? '', number, 'pipeline_recovery_run_required')
  assert.notEqual(env.INPUT_PIPELINE_RUN, env.GITHUB_RUN_ID, 'pipeline_recovery_run_required')
  assert.equal(env.INPUT_PROMOTE_SOURCE ?? '', '', 'pipeline_recovery_promotes_nothing')
  const failed = await priorDeployment(api, env.GITHUB_RUN_ID, env.INPUT_PIPELINE_RUN, 'production')
  const latest = await priorDeployment(api, env.GITHUB_RUN_ID, undefined, 'production')
  assert.ok(latest && String(latest.run.id) === String(failed.run.id) && String(latest.run.run_attempt) === String(failed.run.run_attempt),
    'pipeline_recovery_not_current')
  const summary = failed.summary
  // The publisher runs migrations before its first service write, so a promotion that failed there deployed
  // nothing, restored nothing and carries no rollback; a failed recovery of it keeps an empty restored list.
  // A migration-only release plans no service writes (`changedServices: []`); it is still a writer once
  // migrations began, and recovery must accept that empty planned list with an empty restored list.
  const migrationsOnly = summary.failedStep === 'migrations'
  assert.ok(summary.status === 'failed' && summary.productionPromoted === false
    && (summary.rollback?.status === 'failed' || (migrationsOnly && summary.rollback === undefined)),
  'pipeline_recovery_not_required')
  assert.ok(summary.previousOrigin && summary.bootstrap === false, 'pipeline_recovery_baseline_required')
  const planned = summary.changedServices
  const restored = summary.rollback === undefined ? [] : summary.rollback.services
  assert.ok(Array.isArray(planned) && Array.isArray(restored) && new Set(restored).size === restored.length, 'pipeline_recovery_restore_incomplete')
  if (migrationsOnly) assert.equal(restored.length, 0, 'pipeline_recovery_restore_incomplete')
  else assert.ok(planned.length > 0 && JSON.stringify([...restored].sort()) === JSON.stringify([...planned].sort()),
    'pipeline_recovery_restore_incomplete')
  const selected = await historicalRelease(api, summary.origin?.runId, summary.origin?.runAttempt)
  const previous = await historicalRelease(api, summary.previousOrigin.runId, summary.previousOrigin.runAttempt)
  assert.ok(selected.origin.artifactId === String(summary.origin.artifactId) && selected.manifest.sourceCommit === summary.sourceCommit,
    'pipeline_recovery_release_mismatch')
  assert.ok(previous.origin.artifactId === String(summary.previousOrigin.artifactId)
    && previous.manifest.sourceCommit === summary.previousSourceCommit, 'pipeline_recovery_release_mismatch')
  const qualification = await qualificationOrigin(api, operations)
  const report = resolve(env.RUNNER_TEMP, 'deploy-production')
  await mkdir(report, { recursive: true, mode: 0o700 })
  const variables = { MIKKA_RELEASE_MANIFEST: resolve(report, 'release-manifest.json'),
    MIKKA_RELEASE_RUN_ID: selected.origin.runId, MIKKA_RELEASE_RUN_ATTEMPT: selected.origin.runAttempt,
    MIKKA_RELEASE_ARTIFACT_ID: selected.origin.artifactId,
    MIKKA_CF_OPERATIONS_SHA: operations, MIKKA_CLOUD_SOURCE_SHA: operations,
    MIKKA_OPERATIONS_CI_RUN_ID: qualification.runId, MIKKA_OPERATIONS_CI_RUN_ATTEMPT: qualification.runAttempt,
    MIKKA_OPERATIONS_CI_ARTIFACT_ID: qualification.artifactId, MIKKA_PIPELINE_TARGET: 'production',
    MIKKA_PRODUCTION_MANIFEST: resolve(report, 'previous-manifest.json'),
    MIKKA_ROLLBACK_RECEIPT: resolve(env.RUNNER_TEMP, 'deploy-production-recovery.json'),
    MIKKA_PIPELINE_RECEIPT: resolve(env.RUNNER_TEMP, 'deploy-production-private.json'),
    MIKKA_PIPELINE_SUMMARY: resolve(report, 'pipeline-summary.json') }
  for (const [key, value] of Object.entries(previous.origin)) variables['MIKKA_PRODUCTION_RELEASE_' + { runId: 'RUN_ID', runAttempt: 'RUN_ATTEMPT', artifactId: 'ARTIFACT_ID' }[key]] = value
  await writeFile(variables.MIKKA_RELEASE_MANIFEST, JSON.stringify(selected.manifest, null, 2) + '\n', { mode: 0o600 })
  await writeFile(variables.MIKKA_PRODUCTION_MANIFEST, JSON.stringify(previous.manifest, null, 2) + '\n', { mode: 0o600 })
  await writeFile(variables.MIKKA_ROLLBACK_RECEIPT, JSON.stringify(summary) + '\n', { mode: 0o600 })
  for (const value of Object.values(variables)) assert.ok(!/[\r\n]/.test(value), 'pipeline_env_value_invalid')
  await appendFile(env.GITHUB_ENV, Object.entries(variables).map(([key, value]) => `${key}=${value}\n`).join(''))
  return { status: 'selected', source: selected.manifest.sourceCommit, operations, report }
}

// Node 24 appends the assertion diff to a custom message; report only the code.
export function selectionError(error) {
  const code = error instanceof Error ? error.message.split('\n', 1)[0] : ''
  return /^pipeline_[a-z_]+$/.test(code) ? code : 'pipeline_selection_failed'
}

// Refusals an automatic run holds back instead of failing: no successful run yet of a listed check
// run (still pending, finished unsuccessfully, or never started, including one whose name or workflow
// path in the policy matches nothing), or npm latest below the daemon floor or unreadable. An unknown
// builtin check, a policy that fails its schema, and every integrity refusal still fail the run.
function notReady(error) {
  const reason = selectionError(error)
  const detail = refusalDetail(error)
  return reason === 'pipeline_daemon_latest_behind'
    || (reason === 'pipeline_required_check_failed' && ['releaseChecks:checkRunMissing', 'releaseChecks:checkRunFailed'].includes(detail))
}

/** The cause's own code (`releaseChecks:checkRunMissing`, `npm:latestUnreadable`, `releasePolicy:…`):
 * one `word:word_09` token, never free text. Anything else is dropped. */
export function refusalDetail(error) {
  const cause = error?.cause instanceof Error ? error.cause.message.split('\n', 1)[0] : ''
  return /^[A-Za-z][A-Za-z0-9_]*:[A-Za-z0-9_]+$/.test(cause) ? cause : ''
}

/** Keep selection codes stable; add only bounded request metadata to CLI failures, including wrapped causes. */
export function selectionDiagnostic(error) {
  const reason = selectionError(error)
  const detail = reason === 'pipeline_github_request_failed' ? '' : refusalDetail(error)
  const message = reason + (detail ? ` (${detail})` : '')
  const seen = new Set()
  for (let cause = error; cause instanceof Error && !seen.has(cause); cause = cause.cause) {
    seen.add(cause)
    const requestCode = selectionError(cause)
    if (requestCode !== 'pipeline_github_request_rejected' && requestCode !== 'pipeline_github_request_failed') continue
    const status = Number.isInteger(cause.status) && cause.status >= 400 && cause.status <= 599 ? ` status=${cause.status}` : ''
    const path = typeof cause.path === 'string' ? cause.path.split(/[?#]/, 1)[0] : ''
    const scopedPath = path.length <= 512 && /^alexj11324\/(?:Mikka|mikka-cloud)\/[A-Za-z0-9._/-]+$/.test(path) ? ` path=${path}` : ''
    const request = requestCode + status + scopedPath
    return cause === error ? request : `${message} (${request})`
  }
  return message
}

/** The step-summary block for a held-back automatic promotion: why, and the exact dispatch that recovers it. */
export function notReadySummary({ source, reason, detail, check }, runId) {
  const named = check ? `\`${check}\`` : 'the required check'
  const recover = condition => `**Recovery:** ${condition}, dispatch \`pipeline-promote\` with \`pipeline_run=${runId}\``
    + ` and \`promote_source=${source}\`. That dispatch re-runs every gate.`
  const kept = `Staging passed and stays; nothing was written to production. Code: \`${reason}\`${detail ? ` (\`${detail}\`)` : ''}.`
  let title, body
  if (detail === 'releaseChecks:checkRunFailed') {
    title = 'Production held back: a required check failed'
    body = `**Attention: this is likely a real failure.** The required production check ${named} finished unsuccessfully`
      + ` (failure, cancelled or timed out) on \`${source}\`. Investigate it, fix or re-run it, then promote.\n\n${kept}\n\n`
      + recover(`once ${named} passes on \`${source}\``)
  } else if (detail === 'releaseChecks:checkRunMissing') {
    title = 'Production held back: a required check has not passed yet'
    body = `The required production check ${named} has no successful run on \`${source}\` yet (queued, running or not started).`
      + ` If it never starts, compare its check run name and workflow path in the release policy with the workflow.\n\n${kept}\n\n`
      + recover(`once ${named} passes on \`${source}\``)
  } else {
    title = 'Production held back: npm latest does not meet the daemon floor'
    body = (detail === 'npm:latestUnreadable' ? 'The npm registry did not answer for `@aspectlylabs/mikka` `latest`.'
      : 'npm `latest` for `@aspectlylabs/mikka` is below the candidate\'s `MIN_DAEMON_VERSION`.')
      + ` Installed daemons would be refused.\n\n${kept}\n\n`
      + recover('once npm `latest` meets the floor (promote the daemon with `publish-daemon.yml` if it is behind)')
  }
  return `\n### ${title}\n\n${body}\n`
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    assert.ok(process.argv.length === 2 || (process.argv.length === 3 && process.argv[2] === 'promote'), 'pipeline_usage_invalid')
    const output = await (process.argv[2] === 'promote' ? selectPromotion() : selectPipeline())
    if (process.env.GITHUB_OUTPUT) await appendFile(process.env.GITHUB_OUTPUT,
      Object.entries(output).map(([key, value]) => `${key}=${value}\n`).join(''))
    // The step summary carries the detail; a check that finished unsuccessfully is annotated as an error.
    if (output.status === 'not-ready') console.log(`${output.detail === 'releaseChecks:checkRunFailed'
      ? '::error title=Production held back: a required check failed' : '::warning title=Production held back'}::${output.reason}`
      + `${output.detail ? ` (${output.detail})` : ''}${output.check ? ` ${output.check}` : ''}: staging stands; see the step summary`
      + ` to dispatch pipeline-promote for this run once it is ready.`)
    console.log(JSON.stringify({ status: output.status, source: output.source }))
  } catch (error) {
    console.error(selectionDiagnostic(error))
    process.exitCode = 1
  }
}
