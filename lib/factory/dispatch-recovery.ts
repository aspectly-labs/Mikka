import type { Pool, PoolClient } from 'pg';
import { isDeviceOnline, type DeviceSessionState } from '@mikka/protocol/device';
import { wakeCoordinatorAfterCommit } from '../coordinator/wake-after-commit';
import { queuedDispatch, lockResumableDispatches } from '../tenant-data/factory-dispatch';
import { withPoolTransaction } from '../db/pool-transaction';

type FactoryDispatchFailureReason = 'deviceOffline' | 'deviceDisabled' | 'harnessUnavailable';
type DispatchDevice = DeviceSessionState & { enabled: boolean; harnesses: unknown };

function harnessInstalled(harnesses: unknown, harness: string) {
  return Array.isArray(harnesses) && harnesses.some(info => info && typeof info === 'object' && (info as { harness?: unknown }).harness === harness && (info as { installed?: unknown }).installed === true);
}

/** Null when the device can take the run now. Order: disabled, offline, harness. */
function factoryDispatchFailureReason(device: DispatchDevice, harness: string | null): FactoryDispatchFailureReason | null {
  if (!device.enabled) return 'deviceDisabled';
  if (!isDeviceOnline(device)) return 'deviceOffline';
  if (harness && !harnessInstalled(device.harnesses, harness)) return 'harnessUnavailable';
  return null;
}

async function insertEvent(tx: PoolClient, row: { userId: string; botId: string | null; kind: string; dedupeKey: string; issueId: string | null; runId: string; payload: Record<string, unknown> }) {
  const { rowCount } = await tx.query(`INSERT INTO coordinator_events (id,"userId","botId",kind,"dedupeKey","issueId","runId",payload)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT ("dedupeKey") DO NOTHING`,
  [crypto.randomUUID(), row.userId, row.botId, row.kind, row.dedupeKey, row.issueId, row.runId, JSON.stringify(row.payload)]);
  if (rowCount === 1) wakeCoordinatorAfterCommit(tx, row.userId);
  return rowCount === 1;
}

/**
 * Write path: called in the transaction that queues a Factory run. When the target device cannot
 * take it right now, records one `run_dispatch_failed:<runId>:<reasonCode>`. Returns the reason or null.
 */
export async function recordFactoryDispatchFailure(tx: PoolClient, userId: string, runId: string, attemptId: string | null = null): Promise<FactoryDispatchFailureReason | null> {
  const { rows: [row] } = await queuedDispatch(tx, userId, runId, attemptId);
  if (!row) return null;
  const reason = factoryDispatchFailureReason(row, row.harness);
  if (reason) await insertEvent(tx, { userId, botId: row.botId, kind: 'run_dispatch_failed', dedupeKey: `run_dispatch_failed:${runId}:${reason}`, issueId: row.issueId, runId,
    payload: { taskId: row.taskId ?? null, deviceId: row.id, reasonCode: reason } });
  return reason;
}

/**
 * A new session can resume queued runs once their selected CLI is installed.
 * A refresh only recovers runs with a recorded failure. The event's unique
 * dedupe key decides the winner when reports race. The daemon claims the run.
 */
export async function redispatchQueuedFactoryRuns(pool: Pool, userId: string, deviceId: string, wasUnavailable: boolean): Promise<string[]> {
  return withPoolTransaction(pool, async tx => {
    const { rows } = await lockResumableDispatches(tx, userId, deviceId, wasUnavailable);
    const resumed: string[] = [];
    for (const run of rows) {
      if (factoryDispatchFailureReason(run, run.harness)) continue;
      if (await insertEvent(tx, { userId, botId: run.botId, kind: 'run_redispatched', dedupeKey: `run_redispatched:${run.runId}`, issueId: run.issueId, runId: run.runId, payload: { taskId: run.taskId, deviceId } }))
        resumed.push(run.runId);
    }
    return resumed;
  });
}
