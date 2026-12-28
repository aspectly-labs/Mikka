import { boundedBytes } from '@mikka/protocol/bounded-json'
import { z } from 'zod'
import { commandSchema, ImprovementError } from './contract'
import type { createImprovementStore } from './store'
import type { createSkillAssignments } from './assignments'
import type { createImprovementFactoryBridge } from './factory-bridge'
import type { createSkillRegistry } from './registry'
import type { createSkillEvaluations } from './evaluations'
import { FactoryError } from '../factory/contract'

/** A self-improvement record a command or read names: a run, or a proposal, benchmark instance or evaluation made from runs. */
type ImprovementRecord = { kind: 'run' | 'proposal' | 'instance' | 'evaluation'; id: string }

function required<T>(service: T | undefined): T {
  if (!service) throw new ImprovementError('sourceRequired')
  return service
}

export async function handleImprovement(store: ReturnType<typeof createImprovementStore>, request: Request, userId: string | null,
  assignments?: ReturnType<typeof createSkillAssignments>, bridge?: ReturnType<typeof createImprovementFactoryBridge>, registry?: Pick<ReturnType<typeof createSkillRegistry>, 'registerCandidate'>, evaluations?: Pick<ReturnType<typeof createSkillEvaluations>, 'freezeBenchmark' | 'dispatchNext' | 'beginEvaluation' | 'compare'>,
  /** True for a record the caller may not reach (a workspace token's other workspaces); reads as not found. */
  outside: (record: ImprovementRecord) => Promise<boolean> = async () => false): Promise<Response> {
  const respond = (body: unknown, status = 200) => Response.json(body, { status, headers: { 'Cache-Control': 'private, no-store' } })
  if (!userId) return respond({ error: 'authRequired' }, 401)
  if (!['GET', 'POST'].includes(request.method)) return respond({ error: 'methodNotAllowed' }, 405)
  async function authorize(kind: ImprovementRecord['kind'], id: string) {
    if (await outside({ kind, id })) throw new ImprovementError('notFound')
  }
  try {
    const url = new URL(request.url)
    if (request.method === 'GET') {
      const proposalId = url.searchParams.get('proposalId')
      const proposalReader = proposalId && bridge
      const id = z.uuid().safeParse(proposalReader ? proposalId : url.searchParams.get('runId'))
      if (!id.success) return respond({ error: 'invalid' }, 422)
      await authorize(proposalReader ? 'proposal' : 'run', id.data)
      return respond(proposalReader ? await proposalReader.status(userId, id.data) : await store.read(userId, id.data))
    }
    if (request.headers.get('origin') !== url.origin) return respond({ error: 'originRejected' }, 403)
    // Bound bytes before JSON parsing, even for chunked requests.
    if (!request.body) return respond({ error: 'invalid' }, 422)
    const bytes = await boundedBytes(request.body, 16_384)
    if (!bytes) return respond({ error: 'bodyTooLarge' }, 413)
    let body: unknown
    try { body = JSON.parse(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('utf8')) } catch { return respond({ error: 'invalid' }, 422) }
    const parsed = commandSchema.safeParse(body)
    if (!parsed.success) return respond({ error: 'invalid' }, 422)
    const command = parsed.data
    if ('runId' in command) await authorize('run', command.runId)
    if ('sourceRunId' in command) await authorize('run', command.sourceRunId)
    if ('proposalId' in command) await authorize('proposal', command.proposalId)
    if ('instanceId' in command) await authorize('instance', command.instanceId)
    if ('evaluationId' in command) await authorize('evaluation', command.evaluationId)

    switch (command.action) {
      case 'feedback': return respond(await store.recordFeedback(userId, command))
      case 'propose': return respond(await store.propose(userId, command.runId))
      case 'select_baseline': return respond(await required(assignments).selectBaseline(userId, command.runId))
      case 'select_active': return respond(await required(assignments).selectActive(userId, command.runId))
      case 'rehearse': return respond(await required(bridge).rehearse(userId, command))
      case 'handoff': return respond(await required(bridge).handoff(userId, command))
      case 'register_candidate': return respond(await required(registry).registerCandidate(userId, { proposalId: command.proposalId, binding: command.binding }))
      case 'freeze_benchmark': return respond(await required(evaluations).freezeBenchmark(userId, command.sourceRunId))
      case 'dispatch_training': return respond(await required(evaluations).dispatchNext(userId, command.instanceId, true))
      case 'begin_evaluation': return respond(await required(evaluations).beginEvaluation(userId, command.instanceId, command.proposalId, command.candidateVersionId))
      case 'dispatch_evaluation': return respond(await required(evaluations).dispatchNext(userId, command.evaluationId, false))
      case 'compare_evaluation': return respond(await required(evaluations).compare(userId, command.evaluationId))
    }
  } catch (error) {
    if (error instanceof FactoryError) return respond({ error:error.code },error.code === 'factoryNotFound' ? 404 : 409)
    if (!(error instanceof ImprovementError)) throw error
    return respond({ error: error.code }, error.code === 'notFound' ? 404 : error.code === 'invalid' ? 422 : 409)
  }
}
