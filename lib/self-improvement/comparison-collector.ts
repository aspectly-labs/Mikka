import { createHash } from 'node:crypto'
import { z } from 'zod'
import type { SkillArtifactRef } from '@mikka/protocol/skill'
import { ARTIFACT_EXTENSIONS } from '../artifacts/limits'
import type { EvaluationSettings } from './evaluations'
import type { buildTask } from './report-benchmark'
import { safeErrorSummary } from '@/lib/primitives/cleanup'

const hash = (value: string) => createHash('sha256').update(value).digest('hex')
const MAX_TEXT_BYTES = 64_000

type Observation = {
  caseId: string; arm: 'baseline' | 'candidate'; runId: string; sessionId: string; deviceId: string
  sourceCommit: string; artifact: SkillArtifactRef; mountReceiptId: string
  startedAt: string; finishedAt: string; mountedAt: string; output: string
}
type Version = { artifact: SkillArtifactRef; markdown: string }
export type ComparisonEvidence = {
  evaluationId: string; proposalId: string; issueId: string; instanceId: string
  instanceDigest: string; definitionDigest: string; sourceCommit: string; candidateCommitSha: string
  settings: EvaluationSettings; baseline: Version; candidate: Version
  documentDigests: { baseline: string; candidate: string }
  tasks: ReturnType<typeof buildTask>[]; baselineRuns: Observation[]; candidateRuns: Observation[]
  evidenceDigest: string
}
export type ComparisonDocument = {
  artifactId: string; runId: string; kind: 'markdown' | 'html'; version: number; storageKey: string
  inlineContent: string | null; sha256: string; size: number; createdAt: Date
}
export type ReadComparisonObject = (key: string, size: number) => Promise<string>

/** Only immutable owner-scoped versions are observations. Never follow links in their text. */
export async function collectComparison(userId: string, evidence: ComparisonEvidence,
  documents: ComparisonDocument[], readObject?: ReadComparisonObject) {
  const runs = [...evidence.baselineRuns, ...evidence.candidateRuns]
  let bytes = runs.reduce((sum, run) => sum + Buffer.byteLength(run.output), 0)
  if (documents.length > 100 || bytes > MAX_TEXT_BYTES) return null
  for (const doc of documents) {
    const run = runs.find(run => run.runId === doc.runId)
    if (!run || !z.uuid().safeParse(doc.artifactId).success || !Object.hasOwn(ARTIFACT_EXTENSIONS, doc.kind) ||
      !Number.isSafeInteger(doc.version) || doc.version < 1 || !Number.isSafeInteger(doc.size) || doc.size < 1 ||
      !/^[a-f0-9]{64}$/.test(doc.sha256) || !(Number(doc.createdAt) >= Date.parse(run.mountedAt) &&
        Number(doc.createdAt) <= Date.parse(run.finishedAt)) ||
      doc.storageKey !== `${userId}/${doc.artifactId}/v${doc.version}-${doc.sha256.slice(0, 12)}.${ARTIFACT_EXTENSIONS[doc.kind]}`)
      return null
    bytes += doc.size
    if (bytes > MAX_TEXT_BYTES) return null
  }
  const observations = new Map<string, {
    artifactId: string; version: number; digest: string; kind: string; text: string; recordedAt: string
  }[]>()
  for (const doc of documents) {
    let text: string | undefined
    try { text = doc.inlineContent ?? await readObject?.(doc.storageKey, doc.size) }
    catch (error) {
      console.warn('[self-improvement] Failed to read artifact object for comparison', safeErrorSummary(error))
      return null
    }
    if (typeof text !== 'string' || Buffer.byteLength(text) !== doc.size || hash(text) !== doc.sha256) return null
    const versions = observations.get(doc.runId) ?? []
    versions.push({ artifactId: doc.artifactId, version: doc.version, digest: doc.sha256,
      kind: doc.kind, text, recordedAt: doc.createdAt.toISOString() })
    observations.set(doc.runId, versions)
  }
  const observed = (run: Observation) => ({ ...run, outputDigest: hash(run.output), documents: observations.get(run.runId) ?? [] })
  return { ...evidence, baselineRuns: evidence.baselineRuns.map(observed), candidateRuns: evidence.candidateRuns.map(observed),
    requiresVisual: false as const }
}

export type RegisteredSkillComparison = NonNullable<Awaited<ReturnType<typeof collectComparison>>>
