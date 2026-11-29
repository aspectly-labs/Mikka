import 'server-only'
import { withTaskDevicePresence } from './task-state-presence'
import { attemptStateOf, taskStateOf } from './task-state'
import { taskStateRunColumns } from './task-state-query'
import { readCompactRunFailure } from './run-failure-projection'
import { and, desc, eq, inArray, sql } from 'drizzle-orm'
import { db } from '@/lib/db'
import { agents, agentRuns, bots, devices, issues, issueDocuments, users, runPublications, RUN_OUTCOMES } from '@/lib/db/schema'
import { issueForUser } from '@/lib/issue-access'
import { withIssueWorkspace } from '@/lib/issue-scope-authorization'
import { tokenWorkspace } from '@/lib/tokens/principal'
import { enterprisePrincipal } from '@/lib/enterprise/principal'
import { taskAssignees, taskIdentifiers } from '@/lib/task-identifier-server'
import { githubPullRequestKey, readIssueMetadata, taskWorkOwner } from '@/lib/issue-metadata'
import { taskRelationKinds } from './issue-relations'
import { taskPullConversations } from './task-work-pulls'
import { issueContentToMarkdown } from '@/lib/task-comments/markdown'
import { runBotId } from '@/lib/run-bot-name'
import { taskSchedule, taskScheduleLabels, taskScheduleView } from '@/lib/task-block-runs'
import { enrichActivityActors } from '@/lib/activity-actor-server'
import { taskActivityVersions } from './task-activity-versions'
import { taskActivityFacts } from './task-activity-timeline'
import { taskDocumentStageComments } from './task-stage-comments'
import { deriveIssueActivity } from './issue-activity'
import { actAs } from './acting-user'
import { isThreadRun, threadQuestionView, latestConversationRun } from '@/lib/issue-threads'
import { mobileTaskActivity } from '@/lib/mobile-task-view'
import { issueVisibility, type IssueReader } from '@/lib/issue-visibility'
import { taskBlock } from '@/lib/task-blocked'
import { taskReviewSummaries } from '@/lib/coding-workspace/task-review/summaries'
import type { TaskReviewSummary } from '@/lib/coding-workspace/task-review/projection'

import type { TaskPresentation } from './task-presentation'

function taskPresentationFields(presentation: TaskPresentation) {
  return {
    status: presentation.primaryStatus,
    primaryStatus: presentation.primaryStatus,
    group: presentation.group,
    state: presentation.state,
    reason: presentation.reason,
    blockedBy: presentation.blockedBy,
    factoryStage: presentation.factoryStage,
    runStatus: presentation.runStatus,
    needsAction: presentation.needsAction,
    blockedReason: presentation.blockedReason,
    completion: presentation.completion,
    presentationVersion: presentation.version,
  }
}

/** Locate the persisted tenant through the full reader, then hold fresh
 * membership and re-read every projection. Cookie/default choices are not pins. */
export async function mobileTask(user: Exclude<IssueReader, string>, id: string, explicitWorkspaceId?: string, includeWork = false) {
  const located = await mobileTaskReader(user, id, explicitWorkspaceId)
  if (!located) return null
  const { workspaceId, reader } = located
  // No GitHub request holds the workspace or task lease. Every field below,
  // including the optional work payload, is read under fresh authority after it.
  const reviews = await taskReviewSummaries(reader, [id], workspaceId)
  const read = () => withIssueWorkspace(reader, workspaceId, { issueId: id, action: 'canReadContent' },
    () => readMobileTask(reader, workspaceId, id, reviews.get(id) ?? null))
  const { withTaskWorkspace } = await import('./task-workspace')
  if (!includeWork) {
    const { readTaskPresentations } = await import('./task-presentation-read')
    return withTaskWorkspace(reader, workspaceId, async () => {
      const batch = await readTaskPresentations(reader, { workspaceId, issueIds: [id] })
      const presentation = batch.items[id] ?? null
      if (!presentation) return null
      const detail = await read()
      if (!detail) return null
      return { ...detail, task: { ...detail.task, ...taskPresentationFields(presentation) } }
    })
  }
  const { readTaskWork } = await import('./task-work-read')
  // Hold the tenant across both canonical reads. Recheck the task ACL on the
  // final document read before returning shared web/mobile work to the caller.
  return withTaskWorkspace(reader, workspaceId, async () => {
    const { presentation, factory } = await readTaskWork(reader, workspaceId, id)
    if (!presentation) return null
    const { listIssueConnections } = await import('@/app/actions/issue-operations')
    const connected = await actAs(reader, () => listIssueConnections(id))
    const current = connected.find(row => row.id === id)
    const connections = connected.flatMap(row => {
      const kinds = current ? taskRelationKinds(current, row) : []
      return kinds.length ? [{ id: row.id, identifier: row.identifier, title: row.title, kinds }] : []
    })
    const { listIssueThreads } = await import('@/app/actions/agents')
    const threads = await actAs(reader, () => listIssueThreads(id))
    const conversations = threads.filter(isThreadRun).map(thread => {
      const view = threadQuestionView(thread)
      const outcome = RUN_OUTCOMES.find(outcome => outcome === view.outcome) ?? null
      const state = attemptStateOf({ runId: view.runId, status: view.waiting ? 'waiting_input' : view.status, outcome, pauseReason: view.pauseReason })
      const source = thread.detail
      return { id: thread.id, ownerName: thread.ownerName, state, stopping: view.stopping,
        detail: source ? { createdAt: thread.createdAt, agentId: source.agentId, attemptIds: (thread.attempts ?? []).map(attempt => attempt.runId), name: source.name, agent: source.profile?.name || source.agentName, observedModel: source.observedModel ?? null, summary: source.summary } : null }
    })
    const sources = taskPullConversations(threads, factory)
    const pullRequests = (presentation.pullRequests ?? []).map(pull => {
      const source = sources.get(githubPullRequestKey(pull.url))
      return source ? { ...pull, sourceConversationId: source.id } : pull
    })
    const detail = await read()
    if (!detail) return null
    return {
      ...detail,
      task: {
        ...detail.task,
        ...taskPresentationFields(presentation),
        ...(factory ? { factoryTaskId: factory.task.id } : {}),
      },
      work: { version: 1 as const, connections, conversations, linkedChats: presentation.linkedChats ?? [], pullRequests },
      ...(factory ? { factoryEvents: factory.events } : {}),
    }
  })
}

/** A bound task the caller may read, its stored tenant and a reader pinned to
 * it, or null. A selected workspace that is not the task's own is not a pin. */
export async function mobileTaskReader(user: Exclude<IssueReader, string>, id: string, explicitWorkspaceId?: string) {
  const candidate = await issueForUser(user, id, false, db, { withoutBody: true })
  if (!candidate || candidate.ownershipState !== 'bound' || !candidate.workspaceId
    || (explicitWorkspaceId !== undefined && candidate.workspaceId !== explicitWorkspaceId)) return null
  const workspaceId = candidate.workspaceId
  return { workspaceId, reader: { ...user, [tokenWorkspace]: workspaceId, [enterprisePrincipal]: user[enterprisePrincipal] } }
}

const memberView = (member: { id: string; name: string; image: string | null } | null | undefined) =>
  member ? { id: member.id, name: member.name, image: member.image } : null

async function readMobileTask(user: Exclude<IssueReader, string>, workspaceId: string, id: string, review: TaskReviewSummary | null) {
  const issue = await issueForUser(user, id)
  if (!issue || issue.ownershipState !== 'bound' || issue.workspaceId !== workspaceId) return null
  const metadata = readIssueMetadata(issue.content)
  const owner = taskWorkOwner(metadata)
  const blockerIds = metadata.blockedByIds ?? []
  const visibleBlockers = blockerIds.length ? await issueVisibility(user, false, workspaceId, db, { onlyIssueIds: blockerIds }) : null
  const [identifiers, runs, [decoration], versions, [document], labels, blockers, assignees] = await Promise.all([
    taskIdentifiers([{ id, ownerId: issue.userId, scope: issue.scope, number: metadata.number, issuedIdentifier: issue.issuedIdentifier }]),
    db.select({ ...taskStateRunColumns, pullRequest: runPublications.pullRequest,
      kind: agentRuns.kind, threadRelation: agentRuns.threadRelation, createdAt: agentRuns.createdAt,
      harness: sql<string>`coalesce(${agentRuns.agentDefinition}->>'harness', ${agents.harness})`,
      model: sql<string | null>`${agentRuns.agentDefinition}->>'model'`,
      bot: { id: bots.id, name: bots.name, color: bots.color, shape: bots.shape },
      device: { name: devices.name, kind: devices.kind, deviceType: devices.deviceType },
      location: sql<string | null>`${agentRuns.agentDefinition}->'modelDispatch'->>'location'`,
    }).from(agentRuns).innerJoin(agents, eq(agents.id, agentRuns.agentId))
      .leftJoin(runPublications, and(eq(runPublications.runId, agentRuns.id), eq(runPublications.userId, user.id)))
      .leftJoin(bots, and(eq(bots.id, runBotId), eq(bots.ownerId, user.id), eq(bots.workspaceId, workspaceId)))
      .leftJoin(devices, and(eq(devices.id, agentRuns.deviceId), eq(devices.ownerId, user.id)))
      .where(and(eq(agentRuns.issueId, id), eq(agentRuns.userId, user.id), eq(agentRuns.workspaceId, workspaceId)))
      .orderBy(desc(agentRuns.createdAt), desc(agentRuns.id)),
    db.select({ schedule: taskSchedule(issues.id, user.id, workspaceId), owner: users.name }).from(issues)
      .leftJoin(users, eq(users.id, issues.userId))
      .where(and(eq(issues.id, id), eq(issues.workspaceId, workspaceId), eq(issues.ownershipState, 'bound'))),
    db.select().from(taskActivityVersions(db, id, issue.userId)),
    db.select({ state: issueDocuments.state, stageComments: taskDocumentStageComments(issueDocuments.issueId, workspaceId) }).from(issueDocuments)
      .where(and(eq(issueDocuments.issueId, id), eq(issueDocuments.userId, issue.userId))),
    taskScheduleLabels(),
    visibleBlockers ? db.select({ id: issues.id, status: issues.status, userId: issues.userId, scope: issues.scope, content: issues.content, issuedIdentifier: issues.issuedIdentifier }).from(issues)
      .where(and(inArray(issues.id, blockerIds), visibleBlockers.predicate)) : [],
    // The web's runtime authority: only an active workspace member reads as the assignee.
    taskAssignees([{ id, workspaceId, assignee: metadata.assignee }]),
  ])
  const history = deriveIssueActivity(await enrichActivityActors(versions, issue.userId), [], Infinity)
  const creation = history.find(event => event.kind === 'created')
  const { loadIssueDocument, readIssueThreads } = await import('./task-comments/issue-document')
  const doc = document ? loadIssueDocument(document.state, issue.content) : null
  let timeline
  try {
    const threads = doc ? readIssueThreads(doc) : []
    timeline = taskActivityFacts(history, threads, document?.stageComments)
  }
  finally { doc?.destroy() }
  const task = { ...issue, metadata }
  const attempts = (await withTaskDevicePresence(runs)).map(run => ({ ...run, failureDetails: readCompactRunFailure(run.failureDetails) }))
  const newest = attempts[0]
  const openBlockers = new Set(blockers.filter(blocker => !['done', 'canceled', 'duplicate'].includes(blocker.status)).map(blocker => blocker.id))
  const block = taskBlock(task, newest, blockerId => openBlockers.has(blockerId))
  const blocker = block?.blockerId && blockers.find(row => row.id === block.blockerId)
  if (block && blocker) {
    const names = await taskIdentifiers([{ ...blocker, ownerId: blocker.userId, number: readIssueMetadata(blocker.content).number }])
    block.blockerIdentifier = names.get(blocker.id) ?? null
  }
  const schedule = taskScheduleView(decoration?.schedule ?? null, labels)
  const place = newest?.device
    ? { kind: newest.device.kind === 'cloud' ? 'cloud' as const : newest.device.deviceType, name: newest.device.name }
    : newest?.location === 'cloud' ? { kind: 'cloud' as const, name: 'Cloud' } : null
  return {
    task: {
      id, identifier: identifiers.get(id) ?? null, title: issue.title, description: issueContentToMarkdown(issue.content, { mentionLabels: true }).trim() || null,
      workOwner: owner ? { kind: owner.kind, name: owner.name } : null,
      status: issue.status, priority: issue.priority,
      // What an edit (PATCH) needs: the revision it must match, the chosen state and the assignee.
      revision: issue.revision, stateId: issue.stateId ?? null, assignee: memberView(assignees.get(id)),
      ...taskStateOf(task, newest, { block, schedule }), bot: newest?.bot ?? null,
      replyRunId: latestConversationRun(runs),
      agent: newest ? { harness: newest.harness, model: newest.model } : null, place, schedule,
      review,
    },
    timeline,
    activity: mobileTaskActivity(task, attempts, { by: creation?.actor ? creation.actor.name : decoration?.owner ?? null, createdAt: issue.createdAt }),
    live: { workspaceId, factoryActivityVersion: 1 as const },
  }
}
