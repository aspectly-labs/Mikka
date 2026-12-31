import { sql } from 'drizzle-orm'
import { agentRuns, runCaptures } from '../db/schema'
import { pgStatement } from './pg-statement'

export function ownedReadyCapture(scope: { userId: string; captureId: string }) {
  return pgStatement(sql`SELECT c.id,c.kind,c."contentType",c.title,c.source,c."durationMs",c.size,c.sha256,c."createdAt",c."storageKey",c."inlineContent"
    FROM ${runCaptures} c JOIN ${agentRuns} r ON r.id=c."runId" AND r."userId"=c."userId"
    WHERE c.id=${scope.captureId} AND c."userId"=${scope.userId} AND c.status='ready'`)
}
