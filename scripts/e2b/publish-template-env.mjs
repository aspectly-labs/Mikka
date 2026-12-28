// The deployment owner imports the evidence checks and template settings from the release's producer commit.
import { releaseTemplateRows } from './machine-variants.mjs'
import { isDeepStrictEqual } from 'node:util'
import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'

const finalizationBytes = readFileSync(new URL('./e2b-finalization-files.json', import.meta.url))
const finalizationPolicy = JSON.parse(finalizationBytes)
const finalizationPolicySha = createHash('sha256').update(finalizationBytes).digest('hex')
const certificateBytes = readFileSync(new URL('./e2b-certificate-relinks.json', import.meta.url))
if (createHash('sha256').update(certificateBytes).digest('hex') !== finalizationPolicy.certificateRelinksSha256) throw Error('e2b_certificate_policy_invalid')
const certificateRelinks = JSON.parse(certificateBytes)

const API = 'https://api.vercel.com'
export const PROJECT = 'prj_VdNz3P0FmuRbZKeI40hbCqwR0NVH'
const TEAM = 'team_C7lwxVVvnUicFli6112mvxpv'

const fail = (code) => { throw new Error(code) }

// Startup acceptance still reads the published worker and template identifiers.
export async function api(path, { token, fetchImpl = fetch }) {
  const method = 'GET'
  const url = new URL(path, API)
  if (url.origin !== API) fail('api_origin_invalid')
  url.searchParams.set('teamId', TEAM)
  let response
  try {
    response = await fetchImpl(url, { method, headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(30_000), redirect: 'error' })
  } catch { fail(`vercel_api_unavailable ${method} ${url.pathname}`) }
  // The status only: response bodies are not echoed into CI logs.
  if (!response.ok) fail(`vercel_api_http_${response.status} ${method} ${url.pathname}`)
  try { return await response.json() } catch { fail(`vercel_api_invalid_response ${method} ${url.pathname}`) }
}

/** Which variable names each template: the bot's computer, and a task machine per harness. */
const TEMPLATE_ENV = { desktop: 'E2B_BYO_COMPUTER_TEMPLATE', claude: 'E2B_CLAUDE_TEMPLATE', codex: 'E2B_CODEX_TEMPLATE' }
const REQUIRED_HARNESSES = { desktop: ['claude_code', 'codex'], claude: ['claude_code'], codex: ['codex'] }
const hasModels = (rows, harnesses) => Array.isArray(rows) && harnesses.every(harness => rows.some(row =>
  row?.harness === harness && row.installed === true && (row.models?.length || row.modelSlots?.length)))

export function assertConservation(proof, kind) {
  const valid = row => Number.isSafeInteger(row?.entries) && row.entries > 0 && /^[a-f0-9]{64}$/.test(row.sha256 ?? '')
  const final = proof?.finalization, rules = { ...finalizationPolicy.common, ...finalizationPolicy.templates[kind] }
  for (const certificate of certificateRelinks.filter(row => row.templates.includes(kind))) rules[certificate.path] = {
    kind: { before: 'file', after: 'link' }, sha256: { before: certificate.sha256, after: null },
    target: { before: null, after: certificate.target }, ...(certificate.mode ? { mode: certificate.mode } : {}), _certificate: certificate,
  }
  if (!valid(proof?.before) || !isDeepStrictEqual(proof.before, proof.after)
    || final?.kind !== kind || final?.policySha256 !== finalizationPolicySha
    || !isDeepStrictEqual(final?.originalBefore, proof.before) || !valid(final?.originalAfter)
    || !valid(final?.before) || !isDeepStrictEqual(final.before, final.after)
    || final.before.entries !== proof.before.entries || final.originalAfter.entries !== proof.before.entries
    || !Array.isArray(final.providerChanges)) fail(`runtime_release_conservation_invalid ${kind}`)
  const paths = new Set()
  for (const change of final.providerChanges) {
    const fields = Object.keys(change?.before ?? {}), allowed = rules[change?.path]
    if (paths.has(change?.path) || !fields.length || !allowed
      || (allowed._kind !== undefined && change.kind !== allowed._kind)
      || !isDeepStrictEqual(fields.sort(), Object.keys(change?.after ?? {}).sort())) fail(`runtime_release_conservation_invalid ${kind}`)
    paths.add(change.path)
    const certificate = allowed._certificate
    if (certificate && (change.kind !== 'file' || change.before.kind !== 'file' || change.after.kind !== 'link'
      || !/^[a-f0-9]{64}$/.test(change.resolvedSha256 ?? '')
      || (!certificate.providerRoot && change.resolvedSha256 !== certificate.sha256))) fail(`runtime_release_conservation_invalid ${kind}`)
    for (const field of fields) {
      const before = change.before[field], after = change.after[field], rule = allowed[field]
      if (rule === 'per-boot') {
        if (field !== 'sha256' || ![before, after].every(value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value))) fail(`runtime_release_conservation_invalid ${kind}`)
      } else if (!rule || rule.before !== before || rule.after !== after) fail(`runtime_release_conservation_invalid ${kind}`)
    }
  }
}

export function assertReleaseEvidence({ releaseEvidence, templates, sourceSha, sourceCommit, models }) {
  if (releaseEvidence?.sourceCommit !== sourceCommit || releaseEvidence?.workerSha !== sourceSha) fail('runtime_release_source_invalid')
  const ids = new Set()
  for (const {kind,suffix,row} of releaseTemplateRows(releaseEvidence)) {
    if ((suffix === kind && row?.templateId !== templates[kind]) || !/^[A-Za-z0-9_-]+$/.test(row?.templateId ?? '')
      || ids.has(row.templateId) || row.baseTemplate !== kind || row.preinstalled !== true
      || row.public !== true || row.buildStatus !== 'ready' || !row.buildId) fail(`runtime_release_template_invalid ${kind}`)
    ids.add(row.templateId)
    if (!Array.isArray(row.models) || (suffix === kind ? !isDeepStrictEqual(row.models,models?.[kind]) : !hasModels(row.models, REQUIRED_HARNESSES[kind]))) fail(`runtime_release_models_invalid ${kind}`)
    assertConservation(row.conservation,kind)
  }
}

export function pairEnv({ templates, sourceSha, sourceCommit, models, releaseEvidence }) {
  for (const kind of Object.keys(TEMPLATE_ENV))
    if (!/^[A-Za-z0-9_-]+$/.test(templates?.[kind] ?? '')) fail(`template_id_invalid ${kind}`)
  if (!/^[0-9a-f]{40}$/.test(sourceSha ?? '')) fail('source_sha_invalid')
  for (const [kind, harnesses] of Object.entries(REQUIRED_HARNESSES)) {
    if (!Array.isArray(models?.[kind])) fail(`template_models_invalid ${kind}`)
    for (const harness of harnesses) {
      const report = models[kind].find(row => row?.harness === harness && row.installed === true)
      if (!report || !(report.models?.length || report.modelSlots?.length)) fail(`template_models_missing ${kind} ${harness}`)
    }
  }
  const catalogue = { version: 1, workerSha: sourceSha, ...(sourceCommit ? { sourceCommit } : {}), templates: Object.fromEntries(Object.keys(TEMPLATE_ENV).map(kind => [kind, {
    templateId: templates[kind], baseTemplate: kind, preinstalled: templates[kind] !== kind, models: models[kind],
  }])) }
  if (releaseEvidence?.machineVariants !== undefined) catalogue.machineVariants = releaseTemplateRows(releaseEvidence).map(({kind,row}) => ({
    kind, size:row.machineSize,templateId:row.templateId,cpuCount:row.cpuCount,memoryMB:row.memoryMB,
  }))
  return [
    ...Object.entries(TEMPLATE_ENV).map(([kind, key]) => ({ key, value: templates[kind], type: 'plain', target: ['production'] })),
    { key: 'MIKKA_CLOUD_WORKER_SHA', value: sourceSha, type: 'plain', target: ['production'] },
    { key: 'MIKKA_CLOUD_TEMPLATE_MODELS', value: JSON.stringify(catalogue), type: 'plain', target: ['production'] },
  ]
}
