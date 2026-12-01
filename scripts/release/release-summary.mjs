// One-button release (decision 2026-12-01-1500): the one summary a promoter reads after dispatching
// `cloudflare-api-image.yml` with `release: production`. It reports what each stage did and what production
// serves now (`/mikka/api/version`). It reads, writes nothing anywhere but the step summary, and never fails the run.
import { appendFile } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'
import { PRODUCTION_VERSION_URL } from './web-deploy.mjs'

const SHA = /^[a-f0-9]{40}$/

/** What production serves, or null when the endpoint is unreadable or not Cloudflare's. */
export async function servedVersion(fetchImpl = fetch) {
  try {
    const response = await fetchImpl(PRODUCTION_VERSION_URL, { cache: 'no-store', headers: { 'cache-control': 'no-cache' },
      redirect: 'error', signal: AbortSignal.timeout(15_000) })
    if (!response.ok || !response.headers.has('cf-ray')) { await response.body?.cancel(); return null }
    const value = await response.json()
    return SHA.test(value?.build ?? '') ? { build: value.build, overlay: SHA.test(value.overlaySha ?? '') ? value.overlaySha : null } : null
  } catch {
    return null
  }
}

const stage = result => ({ success: 'passed', failure: 'failed', cancelled: 'cancelled', skipped: 'skipped' })[result] ?? 'did not run'

export function releaseSummary({ source, staging, production, selected, served, runUrl }) {
  const candidate = SHA.test(source ?? '') ? source : null
  const promoted = production === 'success' && selected === 'selected'
  const productionLine = promoted ? 'promoted'
    : selected === 'not-ready' ? 'held back: a required check or the daemon floor is not met yet (see the production job summary; dispatch `pipeline-promote` for this run once it is)'
      : stage(production)
  const servedLine = !served ? 'unreadable'
    : `\`${served.build}\`${served.overlay ? ` (UI \`${served.overlay}\`)` : ''}${candidate ? served.build === candidate ? ', this release' : ', not this release' : ''}`
  const desktop = promoted ? 'starts next from this run (Desktop release workflow)' : 'not started: production was not promoted'
  const outcome = promoted && served?.build === candidate ? 'Released' : promoted ? 'Promoted; the served build differs' : 'Not released'
  return [`## ${outcome}: main ${candidate ? `\`${candidate.slice(0, 12)}\`` : ''}`.trimEnd(), '',
    '| Stage | Result |', '| --- | --- |',
    `| Staging | ${stage(staging)} |`, `| Production | ${productionLine} |`, `| Served now | ${servedLine} |`, `| Desktop | ${desktop} |`,
    '', runUrl ? `Run: ${runUrl}` : '', ''].join('\n')
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { RELEASE_SOURCE, STAGING_RESULT, PRODUCTION_RESULT, PRODUCTION_SELECTED, GITHUB_STEP_SUMMARY, GITHUB_SERVER_URL,
    GITHUB_REPOSITORY, GITHUB_RUN_ID } = process.env
  const summary = releaseSummary({ source: RELEASE_SOURCE, staging: STAGING_RESULT, production: PRODUCTION_RESULT,
    selected: PRODUCTION_SELECTED, served: await servedVersion(),
    runUrl: GITHUB_RUN_ID ? `${GITHUB_SERVER_URL}/${GITHUB_REPOSITORY}/actions/runs/${GITHUB_RUN_ID}` : '' })
  if (GITHUB_STEP_SUMMARY) await appendFile(GITHUB_STEP_SUMMARY, summary)
  console.log(summary)
}
