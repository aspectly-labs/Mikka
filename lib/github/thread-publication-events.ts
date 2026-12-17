import 'server-only'
import { z } from 'zod'
import type { GitHubThreadEvent } from '@mikka/protocol/slash-commands'
import { pool } from '@/lib/db'
import { withWorkspaceFactorJob } from '@/lib/enterprise/workspace-factor-job'
import { withFactoryBackgroundWorkspace } from '@/lib/factory/background-workspace'
import { factoryEventId } from '@/lib/factory/event-id'
import { threadChanged } from '@/lib/live/panels'
import { readThreadPullEventTargets, saveThreadPullEvent, threadPullEventDedupe } from '@/lib/tenant-data/factory-thread-runs'
import { completedCiSuite, type CompletedCiSuite } from './ci-suite-event'
import { authorizedPullWake } from './user-access'

const id = z.number().int().positive().max(Number.MAX_SAFE_INTEGER)
const headSha = z.string().regex(/^[a-f0-9]{40}$/i).transform(value => value.toLowerCase())
const review = z.object({
  action: z.string(),
  installation: z.object({ id }),
  repository: z.object({ id, full_name: z.string().regex(/^[\w.-]+\/[\w.-]+$/) }),
  pull_request: z.object({ number: id, head: z.object({ sha: headSha }) }),
  review: z.object({ id,commit_id:headSha }).optional(),
  comment: z.object({ id,commit_id:headSha }).optional(),
})
type Event = Pick<GitHubThreadEvent, 'id' | 'event'>
type Hint = {
  repository: string; repositoryId: number; installationId: number;
  numbers: number[]; head: string; heads: Record<string,string>; detail: Event;
}

function hint(event:string, payload:unknown, suite:CompletedCiSuite|null): Hint|null {
  if (suite) return { ...suite, head:suite.headSha,
    detail:{ id:`check_suite:${suite.suiteId}:${suite.headSha}:${suite.conclusion}`,
      event:['failure','timed_out','action_required'].includes(suite.conclusion) ? 'ci_failed' : 'ci_completed' } }
  if (event !== 'pull_request_review' && event !== 'pull_request_review_comment') return null
  const parsed = review.safeParse(payload)
  if (!parsed.success) return null
  const detail = event === 'pull_request_review' && parsed.data.action === 'submitted' ? parsed.data.review
    : event === 'pull_request_review_comment' && parsed.data.action === 'created' ? parsed.data.comment : undefined
  if (!detail) return null
  const { repository,installation,pull_request:pull } = parsed.data
  // A webhook can carry today's PR head beside a review of an older commit.
  if (detail.commit_id !== pull.head.sha) return null
  return { repository:repository.full_name.toLowerCase(),repositoryId:repository.id,installationId:installation.id,
    numbers:[pull.number],head:pull.head.sha,heads:{},detail:{id:`${event}:${detail.id}`,event:'review'} }
}

/** Deliver an observation, not instructions or authority. The GitHub App
 * already subscribes to these signed events. The published Factory candidate
 * supplies the Thread; neither the payload nor an ambient Bot chooses it. */
export async function deliverPublishedThreadPullEvent(event:string,payload:unknown,
  { authorize = authorizedPullWake, suite = completedCiSuite(event,payload) }: { authorize?:typeof authorizedPullWake; suite?:CompletedCiSuite|null } = {}) {
  const received = hint(event,payload,suite)
  if (!received) return 0
  const remoteKey = `v2/github.com/${received.repository}`
  const prefix = `https://github.com/${received.repository}/pull/`
  const { rows } = await readThreadPullEventTargets(pool,remoteKey,prefix,received.numbers.map(n=>prefix+n),received.head,received.detail.id)
  let saved = 0
  const authorization = new Map<string,Promise<boolean|null>>()
  for (const target of rows) {
    const number = Number(target.url.slice(prefix.length))
    if (!Number.isSafeInteger(number) || number <= 0 || target.head !== (received.heads[number] ?? received.head)) continue
    const eventKey = factoryEventId('published-thread-pull-event',threadPullEventDedupe(target,received.detail.id))
    // Only the signed provider ID/type is retained; no review body or author.
    const systemEvent: GitHubThreadEvent = { kind:'github_event',...received.detail,pullNumber:number,
      pullUrl:target.url,headSha:target.head,occurredAt:new Date().toISOString() }
    try {
      await withWorkspaceFactorJob(target.userId,target.workspaceId,()=>withFactoryBackgroundWorkspace(pool,target.userId,{kind:'run',id:target.runId},async()=>{
        const scope = JSON.stringify([target.userId,target.workspaceId])
        let access = authorization.get(scope)
        if (!access) {
          access = authorize(target.userId,received.repository,received.repositoryId,received.installationId)
          authorization.set(scope,access)
        }
        if (!(await access)) return
        if ((await saveThreadPullEvent(pool,target,eventKey,systemEvent)).rowCount) {
          saved++
          await threadChanged(pool,target.runId)
        }
      }))
    } catch (error) {
      if (!(error && typeof error === 'object' && 'code' in error && ['factoryNotFound','workspaceAccessDenied'].includes(String(error.code)))) throw error
    }
  }
  return saved
}
