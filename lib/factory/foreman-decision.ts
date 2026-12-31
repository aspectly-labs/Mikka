import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import { blueprintDigest, CORE_FACTORY_BLUEPRINT, type FactoryBlueprint } from './blueprint-spec'
import { evaluateBlueprintNextStage, resolveBlueprintIntake } from './blueprint-engine'
import { answeredWorker, blueprintWorker } from './blueprint-authority'
import { FactoryError, FACTORY_OUTCOMES } from './contract'

// Server-only predecessor binding. An owner reply is evaluated in the context
// of the work it addresses. No client or model can supply one of these fields.
const continuation = z.object({
  taskId:z.uuid(), attemptId:z.uuid(), runId:z.uuid(), producerRunId:z.uuid().optional(), stage:z.enum(['spec','execute','review']),
  outcome:z.enum(FACTORY_OUTCOMES).optional(), revision:z.number().int(), candidateId:z.uuid().nullable(),
  accepted:z.boolean(), currentStage:z.string(), currentAttemptId:z.uuid(), issueId:z.uuid().nullable(), status:z.string(),
  path:z.object({digest:z.string(),transitionIds:z.array(z.string()),resumedVia:z.string().optional()}),
})
const facts = z.object({outcome:z.enum(FACTORY_OUTCOMES),needsSpec:z.boolean(), continuation:continuation.optional()})
export type DelegationFacts=z.infer<typeof facts>

export function foremanDelegation(input:DelegationFacts,definition:FactoryBlueprint=CORE_FACTORY_BLUEPRINT) {
  const parsed = facts.safeParse(input)
  if (!parsed.success) throw new FactoryError('factoryTransition')
  const request = parsed.data
  if (request.continuation?.accepted) {
    // The original attempt keeps the receipt for attribution only. A new
    // assignment must start at intake, without a predecessor or its grants.
    const {issueId,candidateId,stage,path,producerRunId,currentStage,status}=request.continuation
    const completed = (currentStage === 'publish' && status === 'passed') ||
      (currentStage === 'approval' && ['passed','pending','waiting'].includes(status))
    if (!issueId || !candidateId || !completed || stage === 'spec' || (stage === 'review' && !producerRunId))
      throw new FactoryError('factoryTransition')
    blueprintWorker(stage,path,definition)
    delete request.continuation
  } else if (request.continuation && (request.outcome === 'answer') !== (request.continuation.outcome === 'answer')) {
    // Changes in either direction cross the read-only boundary. Start a new
    // assignment without the original session, approvals or write permission.
    const prior = request.continuation
    if (prior.status === 'revoked' || prior.status === 'cancelled') throw new FactoryError('factoryTransition')
    priorWorker(prior, definition)
    delete request.continuation
  } else if (request.continuation?.issueId) {
    // A revision stays on the authorized outcome and cannot approve or
    // restart a plan. Preserve the intake preference for future assignments.
    if (!request.continuation.outcome) throw new FactoryError('factoryTransition')
    request.outcome = request.continuation.outcome
    request.needsSpec = false
  }
  const decision = request.continuation
    ? followUpDecision(request.continuation, request.outcome, definition)
    : resolveBlueprintIntake(definition, request)
  const path = {digest:blueprintDigest(definition), transitionIds:decision.transitionIds,
    ...('resumedVia' in decision && typeof decision.resumedVia === 'string' ? {resumedVia:decision.resumedVia} : {})}
  const {stage,workerId}=blueprintWorker(decision.stage,path,definition)
  return {...path,stage,workerId,...request}
}

function priorWorker(prior: z.infer<typeof continuation>, definition: FactoryBlueprint) {
  const completedAnswer = prior.issueId && prior.currentStage === 'execute' && prior.currentAttemptId === prior.attemptId &&
    prior.stage === 'execute' && prior.status === 'passed' && prior.outcome === 'answer'
  return completedAnswer ? answeredWorker(prior.path, definition) : blueprintWorker(prior.stage, prior.path, definition)
}

function followUpDecision(prior: z.infer<typeof continuation>, outcome: DelegationFacts['outcome'], definition: FactoryBlueprint) {
  if (prior.status === 'revoked') throw new FactoryError('factoryTransition')
  // Stop ends the current worker. Only a newly admitted owner request can
  // enter the blueprint again. No queue or retry inherits that grant.
  if (prior.status === 'cancelled') {
    if (prior.issueId) throw new FactoryError('factoryTransition')
    return resolveBlueprintIntake(definition,{outcome,needsSpec:false})
  }
  const currentExecution = prior.currentStage === 'execute' && prior.currentAttemptId === prior.attemptId
  const source = priorWorker(prior, definition)
  if (!prior.issueId || currentExecution) {
    if (source.stage !== 'execute') throw new FactoryError('factoryTransition')
    return { stage:source.stage, transitionIds:[] as string[], resumedVia:source.via }
  }
  if ((prior.currentStage === 'approval' || prior.currentStage === 'review') &&
      prior.status !== 'passed') {
    const path = evaluateBlueprintNextStage(definition,{ currentInternalStage:prior.currentStage, outcome, repair:true })
    if (path.nextInternalStage === 'execute') return {stage:path.nextInternalStage,transitionIds:path.transitionIds}
  }
  // A plan, publication or obsolete worker cannot be implicitly approved.
  throw new FactoryError('factoryTransition')
}

export type Delegation=ReturnType<typeof foremanDelegation>

export function verifiedDelegation(input:unknown) {
  const saved=facts.safeParse(input)
  if(!saved.success) throw new FactoryError('factoryTransition')
  const actual=foremanDelegation(saved.data)
  if(!isDeepStrictEqual(actual,input)) throw new FactoryError('factoryTransition')
  return actual
}
