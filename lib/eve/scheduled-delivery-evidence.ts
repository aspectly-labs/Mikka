import { createHash } from 'node:crypto'
import { currentNativeDeliveryReceipt } from '@mikka/protocol/node-native-delivery-receipt'

const digest = (value: string) => createHash('sha256').update(value).digest('hex')

/** Read the real Workflow execution context rather than treating a cron sweep as a native wake.
 * Observation only, on an explicitly opted-in preview; neither the SDK nor the schedule ledger is modified. */
export async function observeScheduledDelivery(occurrenceId: string, requestProof: string) {
  const base = { msg: 'schedule_clock_delivery', occurrenceSha256: digest(occurrenceId), requestSha256: digest(requestProof) }
  let detail
  try {
    const { getWorkflowMetadata, getStepMetadata } = await import('workflow')
    const run = getWorkflowMetadata(), step = getStepMetadata()
    detail = { cause: 'workflow', ...currentNativeDeliveryReceipt(), runSha256: digest(run.workflowRunId), stepSha256: digest(step.stepId), attempt: step.attempt }
  } catch {
    // error-cause: qualification evidence is optional; a missing SDK context can never prevent an actual reminder.
    detail = { cause: 'no_workflow_context' }
  }
  console.info(JSON.stringify({ ...base, ...detail }))
}
