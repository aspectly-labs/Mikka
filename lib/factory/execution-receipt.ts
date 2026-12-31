import { runReport, type RunReport } from '@mikka/protocol/run'

export const deliveryCommits = runReport.pick({ sourceCommit: true, deliverableCommit: true }).required()

/** Review and recovery use the same daemon-owned commits as execution. The
 * source commit is a baseline, never the commit for a deliverable check. */
export const deliveryCommitsSql = `jsonb_typeof(producer.report->'sourceCommit')='string'
  AND producer.report->>'sourceCommit' ~ '^[a-f0-9]{40}$'
  AND jsonb_typeof(producer.report->'deliverableCommit')='string'
  AND producer.report->>'deliverableCommit' ~ '^[a-f0-9]{40}$'`
export const reportedCandidateShaSql = `CASE
  WHEN c.kind='deliverable' AND c.sha IS NULL AND ${deliveryCommitsSql} THEN producer.report->>'deliverableCommit'
  WHEN c.kind<>'deliverable' AND c.sha ~ '^[a-f0-9]{40}$' THEN c.sha END`

/** Execution fixes the candidate; independent review gates acceptance.
 * Without an executor verify command, only a daemon-confirmed push can proceed. */
export function executionMatchesCandidate(
  report: Pick<RunReport,'publish'|'verify'|'sourceCommit'|'deliverableCommit'> | null | undefined,
  candidate: { kind?: string; sha: string | null } | undefined,
) {
  if (!candidate) return false
  const { kind, sha } = candidate
  if (kind === 'deliverable') return sha === null && deliveryCommits.safeParse(report).success
  if (kind === 'report') return /^[a-f0-9]{40}$/.test(sha ?? '') && report?.sourceCommit === sha
  return typeof sha === 'string' && /^[a-f0-9]{40}$/.test(sha) && report?.publish?.commit === sha &&
    (report.verify?.status === 'passed' || (report.verify?.status === 'not_run' && report.publish.pushed === true))
}
