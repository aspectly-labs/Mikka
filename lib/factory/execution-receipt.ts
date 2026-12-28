import type { RunReport } from '@mikka/protocol/run'

/** Execution fixes the candidate; independent review/verify still gate acceptance.
 * Without an executor verify command, only a daemon-confirmed push can proceed. */
export function executionMatchesCandidate(
  report: Pick<RunReport,'publish'|'verify'|'sourceCommit'> | null | undefined,
  candidate: { kind?: string; sha: string | null } | undefined,
) {
  if (!candidate) return false
  const { kind, sha } = candidate
  if (kind === 'deliverable') return sha === null && /^[a-f0-9]{40}$/.test(report?.sourceCommit ?? '')
  if (kind === 'report') return /^[a-f0-9]{40}$/.test(sha ?? '') && report?.sourceCommit === sha
  return typeof sha === 'string' && /^[a-f0-9]{40}$/.test(sha) && report?.publish?.commit === sha &&
    (report.verify?.status === 'passed' || (report.verify?.status === 'not_run' && report.publish.pushed === true))
}
