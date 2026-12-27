import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { factoryDispatchDatabase } from "./transaction";
import { systemActor } from "../activity-actor";
import type { FactoryAuthorize } from "./store";
import { FactoryError } from "./contract";

interface Incident {
  id: string;
  issueId: string;
  followupIssueId: string | null;
  fingerprint: string;
  occurrences: number;
}

interface MonitorScope {
  ownerId: string;
  workspaceKey: string;
  checkKey: string;
}

/** Only the authorized event consumer can open an incident. The source issue
 * is fenced before the incident lock. Never reassign a matching fingerprint. */
export async function recordMonitorFailure(tx: PoolClient, input: MonitorScope & {
  fingerprint: string; issueId: string; taskId: string; candidateId: string;
}): Promise<Incident> {
  const source = (await tx.query('SELECT status, "workspaceId", "ownershipState" FROM issues WHERE id=$1 FOR SHARE',[input.issueId])).rows[0];
  if (!source?.workspaceId || source.ownershipState !== 'bound') throw Error("factoryMonitorIdentityRequired");
  await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [JSON.stringify(["monitor-incident",input.ownerId,input.workspaceKey,input.fingerprint])]);
  const { rows: [previous] } = await tx.query<Incident & { checkKey: string }>(
    'SELECT * FROM factory_monitor_incidents WHERE "userId"=$1 AND "workspaceKey"=$2 AND fingerprint=$3 FOR UPDATE',
    [input.ownerId, input.workspaceKey, input.fingerprint],
  );
  if (previous) {
    if (previous.issueId !== input.issueId || previous.checkKey !== input.checkKey) throw new Error("factoryMonitorIncidentConflict");
    const { rows: [incident] } = await tx.query<Incident>(`UPDATE factory_monitor_incidents SET occurrences=occurrences+1,
      status='open',"recoveredObservationId"=NULL,"updatedAt"=clock_timestamp() WHERE id=$1 RETURNING *`, [previous.id]);
    return incident;
  }
  let followupIssueId: string | null = null;
  if (source.status === "done") {
    const { createIssueForUserInTransaction } = await import("../issue-create");
    const followup = await factoryDispatchDatabase(tx).transaction(inner => createIssueForUserInTransaction(inner, input.ownerId, {
      title: `Monitor regression ${input.fingerprint.slice(0, 12)}`,
      content: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text",
        text: `Source issue: ${input.issueId}. Candidate: ${input.candidateId}. Fingerprint: ${input.fingerprint}.`,
      }] }] },
      status: "todo", priority: "normal",
    }, systemActor("factory-monitor"), { workspaceId: source.workspaceId, id: randomUUID(), linearSyncBlocked: true }));
    if (!followup) throw new Error("factoryMonitorFollowupUnavailable");
    followupIssueId = followup.id;
  }
  const { rows: [incident] } = await tx.query<Incident>(`INSERT INTO factory_monitor_incidents
    (id,"userId","workspaceKey",fingerprint,"checkKey","issueId","taskId","candidateId",status,occurrences,"followupIssueId")
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,'open',1,$9) RETURNING *`,
    [randomUUID(), input.ownerId, input.workspaceKey, input.fingerprint, input.checkKey, input.issueId, input.taskId, input.candidateId, followupIssueId]);
  return incident;
}

/** A passing observation recovers every open failure for this check.
 * Authorize the actual evidence destinations, including private follow-ups. */
export async function recoverMonitorIncidents(
  tx: PoolClient, authorize: FactoryAuthorize, { ownerId, workspaceKey, checkKey }: MonitorScope, observationId: string,
) {
  const { rows } = await tx.query<{ id: string; issueId: string }>(`
    SELECT id, coalesce("followupIssueId","issueId") AS "issueId" FROM factory_monitor_incidents
    WHERE "userId"=$1 AND "workspaceKey"=$2 AND "checkKey"=$3 AND status='open' FOR UPDATE`,
    [ownerId, workspaceKey, checkKey]);
  if (!rows.length) return [];
  const issues = [...new Set(rows.map(row => row.issueId))];
  for (const issue of issues) {
    if (!(await authorize(ownerId, issue, tx))) throw new FactoryError("factoryNotFound");
  }
  await tx.query(`UPDATE factory_monitor_incidents SET status='recovered',"recoveredObservationId"=$2,"updatedAt"=now()
    WHERE id=ANY($1::uuid[]) AND "userId"=$3 AND "workspaceKey"=$4 AND "checkKey"=$5 AND status='open'`,
    [rows.map(row => row.id), observationId, ownerId, workspaceKey, checkKey]);
  return issues;
}
