import { realpathSync } from 'node:fs'
import { isDeepStrictEqual } from 'node:util'
import { isTerminalRunState } from '@mikka/protocol'
import type { StartOptions } from '../adapters/types'
import type { RunAssignment } from '../server-link'
import type { JournalEntry, RunJournal } from './journal'

function sameNativeModel(prior: RunAssignment, assignment: RunAssignment) {
  return prior.harness === assignment.harness && prior.model === assignment.model &&
    prior.effort === assignment.effort && prior.serviceTier === assignment.serviceTier &&
    isDeepStrictEqual(prior.subscriptionBinding, assignment.subscriptionBinding) &&
    prior.subscriptionContext?.accountId === assignment.subscriptionContext?.accountId &&
    prior.subscriptionContext?.revision === assignment.subscriptionContext?.revision
}

/** Two null issue IDs do not identify the same workspace. A task must never
 * inherit a standalone tree either, even when they use the same clone. */
export function checkThreadSource(assignment: RunAssignment, source?: JournalEntry) {
  const prior = source?.assignment
  if (assignment.issueId !== null && prior?.issueId !== null) return
  if (!source || !prior || !isTerminalRunState(source.state) ||
      prior.issueId !== null || assignment.issueId !== null || !assignment.threadId ||
      prior.threadId !== assignment.threadId || prior.runId !== assignment.continuesRunId ||
      prior.runId === assignment.runId || prior.deviceId !== assignment.deviceId ||
      prior.repoId !== assignment.repoId || prior.remoteUrl !== assignment.remoteUrl ||
      prior.baseBranch !== assignment.baseBranch || prior.projectEnvironment?.id !== assignment.projectEnvironment?.id ||
      prior.projectEnvironment?.revision !== assignment.projectEnvironment?.revision) {
    throw new Error('Standalone thread workspace mismatch')
  }
  if (assignment.resumeSessionId && (source.sessionId !== assignment.resumeSessionId || !sameNativeModel(prior, assignment))) {
    throw new Error('Standalone thread session mismatch')
  }
}

export function matchesThreadSession(assignment: RunAssignment, options: StartOptions, journal?: Pick<RunJournal, 'get'>) {
  const continuation = options.continueSession
  if (!continuation || assignment.issueId !== null || continuation.runId !== assignment.continuesRunId ||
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
    prior.blueprint?.taskId === assignment.blueprint?.taskId && prior.blueprint?.workerId === assignment.blueprint?.workerId &&
    prior.blueprint?.stage === assignment.blueprint?.stage && prior.blueprint?.digest === assignment.blueprint?.digest &&
    sameNativeModel(prior, assignment) && realpathSync(source.worktree) === realpathSync(options.cwd)
}
