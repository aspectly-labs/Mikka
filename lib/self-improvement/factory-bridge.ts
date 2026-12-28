import type { FactoryWorkspaceBoundary } from '../factory/background-workspace'
import type { Pool, PoolClient } from 'pg'
import { notifyQueuedLocalRun } from '../device-gateway-notify'
import type { createFactoryStore } from '../factory/store'
import type { createFactoryDispatch } from '../factory/dispatch'
import { withFactoryTransaction } from '../factory/transaction'
import { BASELINE_ARTIFACT, BASELINE_MARKDOWN } from './builtin-skill'
import { assignedSkillForRun } from './assignments'
import { digest, ImprovementError, type ImprovementHandoff, type ImprovementRehearsal } from './contract'
import type { createSkillAssignments } from './assignments'
import { createGenerationRequest, generationNote, failureQuality, type FailureQualityProvider } from './regression'

export function createImprovementFactoryBridge(pool: Pool, factory: ReturnType<typeof createFactoryStore>,
  dispatch: ReturnType<typeof createFactoryDispatch>, assignments:ReturnType<typeof createSkillAssignments>, qualityProvider?: FailureQualityProvider,
  // Host/test dependency only; request input never supplies a tenant or bypass.
  withWorkspace: FactoryWorkspaceBoundary = async (userId, taskId, work) =>
    (await import('../factory/background-workspace')).withFactoryBackgroundWorkspace(pool,userId,{kind:'task',id:taskId,botId:null},work)) {
  function execute<T extends { runId: string; replayed: boolean }>(userId: string, taskId: string, write: (tx: PoolClient) => Promise<T>) {
    return withWorkspace(userId, taskId, async () => {
      const result = await withFactoryTransaction(pool, write)
      if (!result.replayed) await notifyQueuedLocalRun(pool, userId, result.runId)
      return { ...result, productionEligible: false }
    })
  }

  async function lockExecution(userId: string, { binding }: ImprovementRehearsal | ImprovementHandoff, tx: PoolClient) {
    const task = await factory.lockForDispatch(userId, binding, binding.attemptId, tx)
    if (task.stage !== 'execute') throw new ImprovementError('runUnavailable')
  }

  return {
    rehearse(userId: string, req: ImprovementRehearsal) {
      return execute(userId, req.binding.taskId, async tx => {
        await lockExecution(userId, req, tx)
        const { binding, agentId, deviceRepoId } = req
        const result = await dispatch(userId, { binding, agentId, deviceRepoId }, tx)
        const selection = await assignments.selectBaseline(userId, result.runId, tx)
        return { ...result, selection }
      })
    },
    async handoff(userId: string, req: ImprovementHandoff) {
      const { rows: [hint] } = await pool.query<{ issueId: string }>(
        'SELECT "issueId" FROM improvement_proposals WHERE id=$1 AND "userId"=$2', [req.proposalId,userId])
      if (!hint || hint.issueId !== req.binding.issueId) throw new ImprovementError('notFound')
      return execute(userId, req.binding.taskId, async tx => {
        await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`improvement-handoff:${userId}:${req.proposalId}`])
        const { rows: [proposal] } = await tx.query('SELECT * FROM improvement_proposals WHERE id=$1 AND "userId"=$2', [req.proposalId,userId])
        if (!proposal || proposal.issueId !== req.binding.issueId) throw new ImprovementError('notFound')
        const { rows: [previous] } = await tx.query<{ request: unknown; runId: string }>('SELECT * FROM improvement_factory_links WHERE "proposalId"=$1', [req.proposalId])
        if (previous && digest(previous.request) !== digest(req)) throw new ImprovementError('conflict')
        // Current Factory authorization/fence still applies on replay. This
        // service never routes a request, creates an approval or passes a gate.
        await lockExecution(userId, req, tx)
        const { rows: sources } = await tx.query(`SELECT r.*,s.snapshot,s.reason,s.outcome,s."scorerDigest",s.bucket AS "scoreBucket",src.bucket AS "sourceBucket",src."scoreId" AS "scoreId",coalesce(repo."remoteUrl",repo."repoPath") AS repository FROM improvement_proposal_sources src
          JOIN improvement_scores s ON s.id=src."scoreId" AND s."userId"=src."userId" JOIN agent_runs r ON r.id=src."runId" AND r.id=s."runId"
          JOIN device_repos repo ON repo.id=r."deviceRepoId" AND repo."userId"=$2
          WHERE src."proposalId"=$1 AND src."userId"=$2 ORDER BY r.id FOR SHARE OF r,repo`, [req.proposalId,userId])
        const { rows:[count] }=await tx.query('SELECT count(*)::int AS total FROM improvement_proposal_sources WHERE "proposalId"=$1',[req.proposalId])
        if (!sources.length || sources.length!==count.total) throw new ImprovementError('sourceRequired')
        for (const run of sources) {
          if (run.userId !== userId || run.issueId !== proposal.issueId || run.agentId !== req.agentId || run.stopRequestedAt ||
            req.deviceRepoId !== run.deviceRepoId || run.snapshot?.repository !== run.repository ||
            !['succeeded','failed'].includes(run.status) || !run.sessionId || !run.finishedAt ||
            run.outcome !== 'failure' || run.scorerDigest !== proposal.scorerDigest || run.scoreBucket !== proposal.bucket || run.sourceBucket !== proposal.bucket ||
            run.snapshot?.runId !== run.id || run.snapshot?.issueId !== run.issueId || run.snapshot?.agentId !== run.agentId ||
            run.snapshot?.deviceRepoId !== run.deviceRepoId || run.snapshot?.sessionId !== run.sessionId ||
            run.snapshot?.skillUsage !== 'assigned') throw new ImprovementError('sourceRequired')
          const provenance = await assignedSkillForRun(tx,userId,run)
          if (run.snapshot.reportDigest !== digest(run.report) || provenance.skillUsage !== 'assigned' || digest(provenance.skillArtifact) !== digest(BASELINE_ARTIFACT) ||
            digest(run.snapshot.skillArtifact) !== digest(provenance.skillArtifact) ||
            run.snapshot.skillReceipt?.id !== provenance.skillReceipt.id) throw new ImprovementError('sourceMismatch')
        }
        const failures = sources.map(run => ({ ...run, id: run.scoreId, runId: run.id }))
        const expected = createGenerationRequest(failures, BASELINE_MARKDOWN, BASELINE_ARTIFACT, await failureQuality(qualityProvider, tx, userId, failures))
        if (proposal.status !== 'awaiting_model_candidate' || digest(proposal.candidate) !== digest(expected.candidate) ||
          digest(proposal.result) !== digest(expected.result)) throw new ImprovementError('sourceMismatch')
        if (previous) return { ...previous, binding: req.binding, replayed: true }
        const note = generationNote(proposal.id, expected.candidate)
        const result = await dispatch(userId,{ binding:req.binding,agentId:req.agentId,deviceRepoId:req.deviceRepoId,note },tx)
        await tx.query(`INSERT INTO improvement_factory_links("proposalId","userId","issueId","taskId","attemptId","runId",request)
          VALUES($1,$2,$3,$4,$5,$6,$7)`, [req.proposalId,userId,proposal.issueId,req.binding.taskId,req.binding.attemptId,result.runId,JSON.stringify(req)])
        return { ...result, proposalId: req.proposalId }
      })
    },
    async status(userId: string, proposalId: string) {
      const { rows:[link] } = await pool.query('SELECT * FROM improvement_factory_links WHERE "proposalId"=$1 AND "userId"=$2',[proposalId,userId])
      if (!link) throw new ImprovementError('notFound')
      const state = await factory.read(userId,link.taskId)
      return { link, factory:state, productionEligible:false }
    },
  }
}
