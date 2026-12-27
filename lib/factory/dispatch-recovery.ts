import type { Pool, PoolClient } from 'pg';
import { isDeviceOnline, type DeviceSessionState } from '@mikka/protocol/device';
import { wakeCoordinatorAfterCommit } from '../coordinator/wake-after-commit';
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
  const { rows: [row] } = await tx.query(`SELECT r.status, r."issueId", r."botId", ag.harness, d.id AS "dId", d.name, d.enabled, d."lastSeenAt", d."sessionOpenedAt", d."sessionClosedAt", d.harnesses,
      (SELECT a."taskId" FROM factory_attempts a WHERE a.id=$3) AS "taskId"
    FROM agent_runs r
    LEFT JOIN agents ag ON ag.id=r."agentId" AND ag."userId"=r."userId"
    JOIN devices d ON d.id=r."deviceId" AND d."ownerId"=r."userId"
    WHERE r.id=$1 AND r."userId"=$2`, [runId, userId, attemptId]);
  if (!row || row.status !== 'queued') return null;
  const reason = factoryDispatchFailureReason(row, row.harness);
  if (reason) await insertEvent(tx, { userId, botId: row.botId, kind: 'run_dispatch_failed', dedupeKey: `run_dispatch_failed:${runId}:${reason}`, issueId: row.issueId, runId,
    payload: { taskId: row.taskId ?? null, deviceId: row.dId, reasonCode: reason } });
  return reason;
}

/**
 * The device is online again: every still-queued Factory run on it that could not be dispatched
 * just before this session opened (`wasUnavailable`) or that recorded `run_dispatch_failed` gets exactly
 * one `run_redispatched` event (dedupe key per run).
 * The run row stays queued, so the daemon's next claim starts it; nothing is queued twice.
 *
 * Single-dispatch guarantee: `ON CONFLICT ("dedupeKey") DO NOTHING` in insertEvent, and only a
 * caller whose insert actually wrote a row (rowCount 1) counts the run as resumed. `FOR UPDATE OF r`
 * and `SKIP LOCKED` only reduce contention between concurrent session reports.
 */
export async function redispatchQueuedFactoryRuns(pool: Pool, userId: string, deviceId: string, wasUnavailable: boolean): Promise<string[]> {
  return withPoolTransaction(pool, async tx => {
    const { rows: [device] } = await tx.query('SELECT id,name,enabled,"sessionOpenedAt","sessionClosedAt",harnesses FROM devices WHERE id=$1 AND "ownerId"=$2', [deviceId, userId]);
    if (!device?.enabled || !isDeviceOnline(device)) return [];
    const { rows } = await tx.query(`SELECT r.id AS "runId", r."issueId", r."botId", t.id AS "taskId"
      FROM agent_runs r
      JOIN factory_attempts a ON a."runId"=r.id
      JOIN factory_tasks t ON t.id=a."taskId" AND t."attemptId"=a.id AND t."userId"=r."userId"
      WHERE r."userId"=$1 AND r."deviceId"=$2 AND r.status='queued' AND t.status NOT IN ('cancelled','revoked')
        AND ($3::boolean OR EXISTS (SELECT 1 FROM coordinator_events e WHERE e."runId"=r.id AND e."userId"=r."userId" AND e.kind='run_dispatch_failed'))
      ORDER BY r."createdAt", r.id FOR UPDATE OF r SKIP LOCKED`, [userId, deviceId, wasUnavailable]);
    const resumed: string[] = [];
    for (const run of rows) {
      if (await insertEvent(tx, { userId, botId: run.botId, kind: 'run_redispatched', dedupeKey: `run_redispatched:${run.runId}`, issueId: run.issueId, runId: run.runId, payload: { taskId: run.taskId, deviceId } }))
        resumed.push(run.runId);
    }
    return resumed;
  });
}
