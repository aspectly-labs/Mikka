import { withRecoveryCronAuthority } from '@/lib/enterprise/execution-authority'
import { afterJob, cronJob } from '@/lib/background'
import { defineRoute } from '@/lib/primitives/define-route'
import { pool } from '@/lib/db'
import { reconcileDue } from '@/lib/reconcile-due'
import { armDueTimer, replaceStaleDueTimers } from '@/lib/due-timer'

// Run recovery's group-turn sweep keeps generating after the answer, as the run-recovery route does.
export const maxDuration = 300
const headers = { 'cache-control': 'no-store' }

const domains = ['wakes', 'schedules', 'deletions', 'audit', 'recovery', 'pushReceipts', 'workspaceEphemera', 'writeReceipts', 'artifactRetirements', 'billingEntitlements'] as const
type Domain = typeof domains[number] | 'taskWorkspaceArchives'
type DomainOutcome = 'completed' | 'failed' | 'skipped' | 'deferred'

function logDomainFailure(domain: string, error: unknown) {
  // Closed diagnostics only: database/provider messages can contain tenant or secret text.
  console.error('Reconcile domain failed', {
    domain,
    name: error instanceof Error ? error.name : typeof error,
    code: error && typeof error === 'object' && 'code' in error ? String((error as { code?: unknown }).code) : undefined,
  })
}

/**
 * The single safety-net sweep (#1371), called every 15 minutes by the minute
 * Worker. Coordinator wakes, schedules, run recovery, account deletion and
 * audit retention and push receipts start from their writes and their durable timers; this recovers only work already due that none of
 * them picked up (a start lost between COMMIT and its wake, a timer that
 * failed). Worst case, such work runs 15 minutes after its due time. An idle
 * call costs two statements: one on the main database, one on the workspace
 * database for the audit outbox.
 */
const handleGET = defineRoute(
  { auth: 'cron-secret', origin: 'any', workspace: 'none' },
  async ({ request }) => {
    let degraded = false
    const domainOutcomes = Object.fromEntries([...domains, 'taskWorkspaceArchives'].map(domain => [domain, 'skipped'])) as Record<Domain, DomainOutcome> & { timerReplacement: DomainOutcome }

    // A timer still running an older deployment's code is replaced here even when no write arms it (#1410).
    // Workflow API calls only; once per kind per process. This infrastructure
    // failure degrades the pass but must not starve independent durable work.
    try {
      await replaceStaleDueTimers()
      domainOutcomes.timerReplacement = 'completed'
    } catch (error) {
      domainOutcomes.timerReplacement = 'failed'
      degraded = true
      logDomainFailure('timerReplacement', error)
    }

    try {
      const { factoryLifecycleEnabled } = await import('@/lib/factory/runtime')
      const { workspacePool } = await import('@/lib/workspace-db')
      const due = await reconcileDue(pool, { factoryLifecycle: factoryLifecycleEnabled(), workspace: workspacePool })
      for (const domain of domains) if (due[domain]) domainOutcomes[domain] = 'deferred'
      const counts: Record<string, unknown> = { ...due }

      async function runDomain<T>(domain: Domain, timer: Parameters<typeof armDueTimer>[0] | null, work: () => Promise<T>): Promise<T | undefined> {
        if (request.signal.aborted) {
          domainOutcomes[domain] = 'deferred'
          return undefined
        }
        try {
          const result = await work()
          domainOutcomes[domain] = 'completed'
          return result
        } catch (error) {
          domainOutcomes[domain] = 'failed'
          degraded = true
          logDomainFailure(domain, error)
          return undefined
        } finally {
          // Rearming is part of the domain's recovery contract, never a reason
          // to skip later independent domains.
          if (timer) {
            try { await armDueTimer(timer) }
            catch (error) {
              domainOutcomes[domain] = 'failed'
              degraded = true
              logDomainFailure(`${domain}:rearm`, error)
            }
          }
        }
      }

      // Every due wake triages its events through the Decisions API. One sweep shares their
      // read-only admission and payer reads per workspace (decisionBatchCache), as a webhook
      // batch does, instead of repeating the same billing reads for each event.
      if (due.wakes) {
        const wakeCounts = await runDomain('wakes', null, async () => {
          const [{ retryCoordinatorWakes }, { decisionBatchCache }] = await Promise.all([import('@/lib/coordinator/wake'), import('@/lib/abuse/context')])
          return decisionBatchCache.run(new Map(), () => retryCoordinatorWakes())
        })
        if (wakeCounts !== undefined) counts.wakeCounts = wakeCounts
      }
      if (due.schedules) {
        const scheduleCounts = await runDomain('schedules', 'schedules', async () => (await import('@/lib/schedules/runtime')).sweepSchedules())
        if (scheduleCounts !== undefined) counts.scheduleCounts = scheduleCounts
      }
      if (due.deletions) {
        const deletionCounts = await runDomain('deletions', 'account-deletions', async () => {
          const [{ sweepAccountDeletions }, { cleanupChatFiles }] = await Promise.all([import('@/lib/account/deletion-jobs'), import('@/lib/chat-attachments/store')])
          return { ...await sweepAccountDeletions(), attachments: await cleanupChatFiles() }
        })
        if (deletionCounts !== undefined) counts.deletionCounts = deletionCounts
      }
      if (due.audit) {
        const auditCounts = await runDomain('audit', 'audit-retention', async () => {
          const [{ deliverWorkspaceAudits }, { sweepAuditRetention }] = await Promise.all([import('@/lib/audit/delivery'), import('@/lib/audit/retention')])
          return { delivery: await deliverWorkspaceAudits(), ...await sweepAuditRetention() }
        })
        if (auditCounts !== undefined) counts.auditCounts = auditCounts
      }
      if (due.recovery) {
        const recoveryCounts = await runDomain('recovery', 'run-recovery', async () =>
          withRecoveryCronAuthority(request, async () => {
            const recovery = await import('@/lib/run-recovery')
            const counts = await recovery.recoverRuns(work => afterJob('cron:reconcile/group-turns', () => withRecoveryCronAuthority(request, work)), undefined, { skipTaskWorkspaceArchives: true })
            if ('failedSweeps' in counts) throw new recovery.RunRecoveryDegradedError(counts.failedSweeps)
            return counts
          }))
        if (recoveryCounts !== undefined) counts.recoveryCounts = recoveryCounts
      }
      if (due.pushReceipts) {
        const pushReceiptCounts = await runDomain('pushReceipts', null, async () => (await import('@/lib/mobile-push-delivery')).recoverPhonePushReceipts())
        if (pushReceiptCounts !== undefined) counts.pushReceiptCounts = pushReceiptCounts
      }
      if (due.workspaceEphemera) {
        const workspaceCleanup = await runDomain('workspaceEphemera', null, async () => (await import('@/lib/coding-workspace/retention')).cleanupWorkspaceEphemera(pool))
        if (workspaceCleanup !== undefined) counts.workspaceCleanup = workspaceCleanup
      }
      if (due.writeReceipts) {
        const writeReceipts = await runDomain('writeReceipts', null, async () => (await import('@/lib/operations/write-receipt-sweep')).sweepWriteReceipts(pool))
        if (writeReceipts !== undefined) counts.writeReceipts = writeReceipts
      }
      if (due.artifactRetirements) {
        const artifactCleanup = await runDomain('artifactRetirements', null, async () => (await import('@/lib/artifacts/retirement')).sweepArtifactRetirements(request.signal))
        if (artifactCleanup !== undefined) counts.artifactCleanup = artifactCleanup
      }
      if (due.billingEntitlements) {
        const billingEntitlements = await runDomain('billingEntitlements', 'billing-entitlements', async () => (await import('@/lib/billing/entitlement-outbox')).drainBillingEntitlements())
        if (billingEntitlements !== undefined) counts.billingEntitlements = billingEntitlements
      }

      // This cron owns archive pruning once per tick. Keep provider configuration
      // and the archive schema probe out of the unrelated core due/read path.
      try {
        const { portableTaskArchiveEnabled } = await import('@/lib/cloud-computer/e2b-task-workspace-archive')
        if (portableTaskArchiveEnabled()) {
          const { taskWorkspaceArchivesDue } = await import('@/lib/cloud-computer/task-workspace-archive-due')
          if (await taskWorkspaceArchivesDue(pool)) {
            domainOutcomes.taskWorkspaceArchives = 'deferred'
            const removed = await runDomain('taskWorkspaceArchives', null, async () =>
              (await import('@/lib/cloud-computer/task-workspace-archive-store')).sweepDueTaskWorkspaceArchives(pool))
            if (removed !== undefined) counts.taskWorkspaceArchivesRemoved = removed
          }
        }
      } catch (error) {
        domainOutcomes.taskWorkspaceArchives = 'failed'
        degraded = true
        logDomainFailure('taskWorkspaceArchives', error)
      }

      const body = { ...counts, domainOutcomes }
      if (degraded) return Response.json({ error: 'reconcileDegraded', ...body }, { status: 502, headers })
      return Response.json(body, { headers })
    }
    catch { return Response.json({ error: 'reconcileFailed' }, { status: 502, headers }) }
  },
)

export const GET = cronJob('reconcile', handleGET)
