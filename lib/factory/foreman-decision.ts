import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import { blueprintDigest, CORE_FACTORY_BLUEPRINT, type FactoryBlueprint } from './blueprint-spec'
import { resolveBlueprintIntake } from './blueprint-engine'
import { blueprintWorker } from './blueprint-authority'
import { FactoryError, FACTORY_OUTCOMES } from './contract'

const facts = z.object({outcome:z.enum(FACTORY_OUTCOMES),needsSpec:z.boolean()})
export type DelegationFacts=z.infer<typeof facts>

export function foremanDelegation(input:DelegationFacts,definition:FactoryBlueprint=CORE_FACTORY_BLUEPRINT) {
  const request=facts.parse(input)
  const decision=resolveBlueprintIntake(definition,request)
  const path={digest:blueprintDigest(definition),transitionIds:decision.transitionIds}
  const {stage,workerId}=blueprintWorker(decision.stage,path,definition)
  return {...path,stage,workerId,...request}
}

export type Delegation=ReturnType<typeof foremanDelegation>

export function verifiedDelegation(input:unknown) {
  const saved=facts.safeParse(input)
  if(!saved.success) throw new FactoryError('factoryTransition')
  const actual=foremanDelegation(saved.data)
  if(!isDeepStrictEqual(actual,input)) throw new FactoryError('factoryTransition')
  return actual
}
