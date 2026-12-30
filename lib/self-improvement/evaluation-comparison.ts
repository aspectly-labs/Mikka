import { z } from 'zod'
import { isDecisionReceiptModel } from '../coordinator/decision'
import { digest, ImprovementError } from './contract'
import { EFFECT_SCORER, type SkillEffectAssessment } from './semantic-assessment'
import type { RegisteredAssessment } from './registered-evaluation'
import type { ComparisonEvidence } from './comparison-collector'

/** Only mechanical identities and evidence digests. No model or object I/O
 * belongs in the transaction that reads/revalidates this snapshot. */
export interface EvaluationComparisonSnapshot {
  evaluationId:string;instanceId:string;proposalId:string;candidateVersionId:string;
  scope:{issueId:string;agentId:string;repoId:string;sourceCommit:string;factoryTaskId:string;candidateId:string};
  instanceDigest:string;baselineSha256:string;candidateSha256:string;evidenceDigest:string;
}
export interface ModelEvaluationResult {
  kind:'registered-skill-model-v1';evaluationId:string;instanceId:string;proposalId:string;candidateVersionId:string;
  scope:EvaluationComparisonSnapshot['scope'];evidenceDigest:string;comparisonSnapshotDigest:string;
  passed:boolean;semantic:SkillEffectAssessment;independentVerification:false;productionEligible:false;
}
export type StoredEvaluation={result:unknown;digest:string}
const sha=(value:unknown)=>typeof value==='string'&&/^[a-f0-9]{64}$/.test(value)

/** Reject historical CPU/keyword results rather than relabeling them as a
 * model invocation. The immutable historical row remains untouched. */
function isModelEvaluationResult(value:unknown):value is ModelEvaluationResult {
  if(!value||typeof value!=='object')return false
  const r=value as ModelEvaluationResult,s=r.semantic,e=s?.execution
  return r.kind==='registered-skill-model-v1'&&r.independentVerification===false&&r.productionEligible===false&&
    !!s&&s.kind==='semantic_skill_comparison'&&s.status==='assessed'&&
    ['improved','not_improved','regressed'].includes(s.outcome)&&s.reason==='model_assessment'&&
    s.independentVerification===false&&s.productionEligible===false&&digest(s.scorer)===digest(EFFECT_SCORER)&&
    s.improved===(s.outcome==='improved')&&s.noRegression===(s.outcome!=='regressed')&&
    r.passed===(s.improved===true&&s.noRegression===true)&&sha(s.evidenceDigest)&&
    sha(s.artifactBaselineSha256)&&sha(s.artifactCandidateSha256)&&sha(r.comparisonSnapshotDigest)&&
    !!e&&z.uuid().safeParse(e.executionId).success&&isDecisionReceiptModel(e.modelId)&&
    typeof e.providerGenerationId==='string'&&/^[a-zA-Z0-9_-]{1,200}$/.test(e.providerGenerationId)&&sha(e.requestDigest)&&
    Number.isFinite(Date.parse(e.startedAt))&&Number.isFinite(Date.parse(e.completedAt))&&
    Date.parse(e.startedAt)<=Date.parse(e.completedAt)&&Array.isArray(e.imageDigests)&&
    e.imageDigests.every(sha)&&e.vision===(e.imageDigests.length?'image-input-submitted':'no-image-input')
}
export function currentModelEvaluation(stored:StoredEvaluation,snapshot:EvaluationComparisonSnapshot):ModelEvaluationResult {
  const result=stored.result
  if(!isModelEvaluationResult(result)||stored.digest!==digest(result)||
    result.comparisonSnapshotDigest!==digest(snapshot)||result.evidenceDigest!==snapshot.evidenceDigest||
    result.evaluationId!==snapshot.evaluationId||result.instanceId!==snapshot.instanceId||
    result.proposalId!==snapshot.proposalId||result.candidateVersionId!==snapshot.candidateVersionId||
    digest(result.scope)!==digest(snapshot.scope)||result.semantic.benchmarkDigest!==snapshot.instanceDigest||
    result.semantic.artifactBaselineSha256!==snapshot.baselineSha256||result.semantic.artifactCandidateSha256!==snapshot.candidateSha256)
    throw new ImprovementError('sourceMismatch')
  return result
}
/** A pending response is never a judgment and cannot occupy the immutable result slot. */
export function evaluationResult(snapshot: EvaluationComparisonSnapshot, evidence: ComparisonEvidence,
  assessment: RegisteredAssessment | undefined, unavailable: string): ModelEvaluationResult {
  const { evaluationId, instanceId, proposalId, candidateVersionId, scope, evidenceDigest } = snapshot
  const pending: SkillEffectAssessment = {
    kind: 'semantic_skill_comparison', benchmark: null, benchmarkDigest: snapshot.instanceDigest,
    baselineDigest: '', candidateDigest: '', status: 'pending', outcome: 'unknown',
    reason: unavailable, noRegression: null, improved: null, execution: null, evidenceDigest: null,
    scorer: EFFECT_SCORER, independentVerification: false, productionEligible: false,
  }
  const record: ModelEvaluationResult = {
    kind: 'registered-skill-model-v1', evaluationId, instanceId, proposalId, candidateVersionId, scope, evidenceDigest,
    comparisonSnapshotDigest: digest(snapshot), passed: assessment?.improved === true && assessment.noRegression === true,
    semantic: assessment ?? pending, independentVerification: false, productionEligible: false,
  }
  if (!assessment) return record
  if (digest(assessment.registeredBinding) === digest({ evaluationId, instanceId, proposalId, candidateVersionId,
    issueId: scope.issueId, sourceCommit: scope.sourceCommit }) &&
    assessment.benchmarkDigest === snapshot.instanceDigest && assessment.evidenceDigest === evidence.evidenceDigest &&
    assessment.baselineDigest === evidence.documentDigests.baseline && assessment.candidateDigest === evidence.documentDigests.candidate &&
    assessment.artifactBaselineSha256 === snapshot.baselineSha256 && assessment.artifactCandidateSha256 === snapshot.candidateSha256) {
    if (assessment.status === 'pending')
      return { ...record, passed: false, semantic: { ...assessment, improved: null, noRegression: null } }
    if (isModelEvaluationResult(record)) return record
  }
  return { ...record, passed: false, semantic: { ...pending, reason: 'assessment_binding_mismatch' } }
}
