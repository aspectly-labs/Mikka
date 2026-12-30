import { resolve } from 'node:path'
import { realpathSync } from 'node:fs'
import { isDeepStrictEqual } from 'node:util'
import { isTerminalRunState } from '@mikka/protocol'
import type { StartOptions } from '../adapters/types'
import type { RunAssignment } from '../server-link'
import type { JournalEntry, RunJournal } from './journal'

function sameNativeModel(prior: RunAssignment, assignment: RunAssignment) {
  return prior.harness === assignment.harness && prior.localCli === assignment.localCli && prior.model === assignment.model &&
    prior.effort === assignment.effort && prior.serviceTier === assignment.serviceTier &&
    isDeepStrictEqual(prior.subscriptionBinding, assignment.subscriptionBinding) &&
    prior.subscriptionContext?.accountId === assignment.subscriptionContext?.accountId &&
    prior.subscriptionContext?.revision === assignment.subscriptionContext?.revision
}

/** A task can start a new Worker in an existing checkout. Reopening a
 * conversation also requires the exact prior turn, thread and Blueprint role.
 * Suspended Factory questions carry their own original-session receipt. */
export function checkThreadSource(assignment: RunAssignment, source?: JournalEntry) {
  const prior = source?.assignment
  const task = assignment.issueId !== null
  if (task && prior?.issueId !== null && (!assignment.resumeSessionId || assignment.requireSessionResume)) return
  if (!source || !prior || !isTerminalRunState(source.state) ||
      prior.issueId !== assignment.issueId || !assignment.threadId ||
      prior.threadId !== assignment.threadId || prior.runId !== assignment.continuesRunId ||
      prior.runId === assignment.runId || prior.deviceId !== assignment.deviceId ||
      prior.repoId !== assignment.repoId || prior.remoteUrl !== assignment.remoteUrl ||
      prior.baseBranch !== assignment.baseBranch || prior.projectEnvironment?.id !== assignment.projectEnvironment?.id ||
      prior.projectEnvironment?.revision !== assignment.projectEnvironment?.revision)
    throw new Error(task ? 'Task thread workspace mismatch' : 'Standalone thread workspace mismatch')
  if (assignment.resumeSessionId && (source.sessionId !== assignment.resumeSessionId || source.waitingQuestionId ||
      !sameNativeModel(prior, assignment) || (task && (!assignment.blueprint || !sameWorker(prior, assignment)))))
    throw new Error(task ? 'Task thread session mismatch' : 'Standalone thread session mismatch')
}

function sameWorker(prior: RunAssignment, assignment: RunAssignment) {
  return prior.blueprint?.taskId === assignment.blueprint?.taskId && prior.blueprint?.workerId === assignment.blueprint?.workerId &&
    prior.blueprint?.stage === assignment.blueprint?.stage && prior.blueprint?.digest === assignment.blueprint?.digest
}

export function matchesThreadSession(assignment: RunAssignment, options: StartOptions, journal?: Pick<RunJournal, 'get'>) {
  const continuation = options.continueSession
  if (!continuation || assignment.requireSessionResume || assignment.questionId || continuation.runId !== assignment.continuesRunId ||
      continuation.sessionId !== assignment.resumeSessionId || options.model !== assignment.model ||
      options.effort !== assignment.effort || options.serviceTier !== assignment.serviceTier) return false
  const source = journal?.get(continuation.runId)
  if (!source?.worktree || realpathSync(source.worktree) !== realpathSync(options.cwd)) return false
  checkThreadSource(assignment, source)
  return true
}

/** A suspended Factory worker continues under the original account with a fresh run credential. */
export function matchesQuestionSession(assignment: RunAssignment, options: StartOptions, journal?: Pick<RunJournal, 'get'>) {
  const continuation = options.continueSession
  if (!assignment.requireSessionResume || !assignment.issueId || !assignment.questionId || !assignment.resumeSessionId ||
      !continuation || continuation.runId !== assignment.continuesRunId || continuation.sessionId !== assignment.resumeSessionId ||
      options.model !== assignment.model || options.effort !== assignment.effort || options.serviceTier !== assignment.serviceTier) return false
  const source = journal?.get(continuation.runId)
  if (!source?.worktree || !isTerminalRunState(source.state) || source.sessionId !== continuation.sessionId) return false
  const prior = source.assignment
  // An explicit recovery may name the last attempt that accepted this answer and then failed.
  const recovery = source.state === 'failed' && source.questionResumeState === 'accepted' && prior.requireSessionResume
  if ((source.waitingQuestionId ?? (recovery ? prior.questionId : undefined)) !== assignment.questionId) return false
  return prior.runId === continuation.runId && prior.runId !== assignment.runId &&
    prior.issueId === assignment.issueId && prior.deviceId === assignment.deviceId && prior.repoId === assignment.repoId &&
    sameWorker(prior, assignment) && sameNativeModel(prior, assignment) && realpathSync(source.worktree) === realpathSync(options.cwd)
}

/** Reuse a native conversation only in the worktree that belongs to it.
 * An already restarted session has its own prompt and no new owner input. */
export function threadContinuation(assignment: RunAssignment, entry: JournalEntry, options: {
  supportsResume: boolean; continued: boolean; ownWorktree: string; claudeGoal: boolean
}) {
  const resuming = entry.sessionId !== null && options.supportsResume
  const priorTree = options.continued || (entry.worktree !== null && resolve(entry.worktree) !== resolve(options.ownWorktree))
  const continueSession = !resuming && options.supportsResume && priorTree && assignment.resumeSessionId && assignment.continuesRunId
    ? {
        sessionId: assignment.resumeSessionId, runId: assignment.continuesRunId,
        ...(assignment.followUpControl ? { followUpControl: assignment.followUpControl } : {}),
      }
    : undefined
  if (assignment.requireSessionResume && (resuming ? entry.sessionId !== assignment.resumeSessionId : !continueSession))
    throw new Error('factory_question_session_resume_required')
  if (assignment.codexGoal && assignment.resumeSessionId && !continueSession)
    throw new Error('The original Codex Goal session is unavailable')
  if (options.claudeGoal && !continueSession)
    throw new Error('Original Claude session is unavailable for Goal')
  if (assignment.resumeSessionId && (resuming ? entry.sessionId !== assignment.resumeSessionId : !continueSession))
    throw new Error('The original session cannot be resumed in this worktree')
  return { resuming, continueSession }
}
