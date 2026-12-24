import type { PoolClient } from 'pg';
import { z } from 'zod';
import { QUIET_REPLY } from '../attention/handoff';
import type { ChatItem } from '../coordinator/context';
import { MAX_USER_IMAGES, USER_IMAGE_MEDIA_TYPES } from '../coordinator/user-attachments';
import { jsonbFlagIsNotTrueSql, jsonbSafeUuidExprSql, jsonbTextSql } from '../primitives/jsonb-predicates';
import { FactoryError } from './contract';
import type { createFactoryStore } from './store';

const jsonArray = (field: string) => `CASE WHEN jsonb_typeof(${field})='array' THEN ${field} ELSE '[]'::jsonb END`;
const originMediaType = jsonbTextSql('photo', 'mediaType');
// The ChatView count is only a presentation signal. Compare the actual stored
// file parts to the same original person event, in order, entirely inside APP.
const originalPhotoEvidence = `AND CASE WHEN $5::jsonb ? m."messageId"::text THEN
      m.role='user' AND e."deliveredAt" IS NOT NULL AND ${jsonbTextSql('e.payload', 'source')}='person'
      AND ${jsonbFlagIsNotTrueSql('e.payload', 'stoppedBeforeTurn')}
      AND EXISTS (
        SELECT 1 FROM coordinator_messages original
        CROSS JOIN LATERAL (
          SELECT jsonb_agg(jsonb_build_array(part->'mediaType',part->'data') ORDER BY idx) AS parts
          FROM jsonb_array_elements(${jsonArray("original.message->'content'")}) WITH ORDINALITY AS file(part,idx)
          WHERE ${jsonbTextSql('part', 'type')}='file' AND ${jsonbTextSql('part', 'mediaType')} LIKE 'image/%'
        ) shown
        WHERE original.id=m."messageId"
          AND (original.message#>>'{mikkaDisplay,kind}'='person' OR NOT (original.message ? 'mikkaDisplay'))
          AND to_jsonb(jsonb_array_length(shown.parts))=($5::jsonb->(m."messageId"::text))
          AND shown.parts=(
            SELECT jsonb_agg(CASE WHEN ${originMediaType} IN (${USER_IMAGE_MEDIA_TYPES.map(type => `'${type}'`).join(',')})
              AND ${jsonbTextSql('photo', 'dataUrl')} LIKE ('data:'||(${originMediaType})||';base64,_%')
              AND jsonb_typeof(photo->'byteLength')='number' AND ${jsonbTextSql('photo', 'sha256')} ~ '^[a-f0-9]{64}$'
              THEN jsonb_build_array(photo->'mediaType',photo->'dataUrl') END ORDER BY idx)
            FROM jsonb_array_elements(${jsonArray("e.payload->'images'")}) WITH ORDINALITY AS recorded(photo,idx)
          )
      )
    ELSE true END`;

// The bind receipt retains the original request epoch after the task advances.
// This SQL is evidence only, not task authorization.
const historyPlacements = (photos: boolean) => `WITH old_message AS (
    SELECT m.id AS "messageId",${jsonbTextSql('m.message', 'role')} AS role,
      ${jsonbSafeUuidExprSql("m.message#>>'{mikkaUserEvent,id}'")} AS "sourceId",
      ${jsonbTextSql('m.message', 'mikkaStreamId')} AS "streamId"
    FROM coordinator_messages m
    JOIN bots b ON b.id=m."botId" AND b."ownerId"=m."userId" AND b."workspaceId"=$4
    WHERE m.id=ANY($1::uuid[]) AND m."userId"=$2 AND m."botId"=$3
      AND ${jsonbTextSql('m.message', 'mikkaFailure')} IS NULL
        AND ${jsonbFlagIsNotTrueSql('m.message', 'mikkaStopped')}
      AND NOT (m.message ? 'mikkaSuperseded')
      AND ${jsonbFlagIsNotTrueSql('m.message', 'mikkaRetried')}
      AND m.message#>>'{mikkaDisplay,kind}' IS DISTINCT FROM 'hidden'
  ), source_ids AS (
    SELECT m."messageId",m."sourceId",m.role FROM old_message m WHERE m.role='user' AND m."sourceId" IS NOT NULL
    UNION
    SELECT m."messageId",t.source_event_id,m.role FROM old_message m
    JOIN eve_sessions s ON s.owner_id=$2 AND s.bot_id=$3 AND s.workspace_id=$4 AND s.surface='web'
    JOIN eve_turn_sources t ON t.session_id=s.session_id AND m."streamId"='eve:'||s.session_id||':'||t.turn_id
    JOIN eve_projection_receipts p ON p.session_id=t.session_id AND p.event_key=t.turn_id
    WHERE m.role='assistant'
  ), source AS (
    SELECT m."messageId",e.id,e."issueId" FROM source_ids m
    JOIN coordinator_events e ON e.id=m."sourceId" AND e."userId"=$2 AND e."botId"=$3 AND e.kind='user_message'
    WHERE (m.role='user' OR e."deliveredAt" IS NOT NULL)
      AND ${jsonbTextSql('e.payload', 'source')} IS DISTINCT FROM 'schedule_due'
      ${photos ? originalPhotoEvidence : ''}
  ), placements AS (
    SELECT e."messageId",t.id AS "taskId",thread.id AS "threadId"
    FROM source e
    JOIN factory_tasks t ON t."userId"=$2 AND t."botId"=$3 AND t."workspaceId"=$4
      AND (e."issueId" IS NULL OR e."issueId"=t."issueId")
    JOIN factory_attempts a ON a."taskId"=t.id AND a.stage='execute'
    JOIN factory_events f ON f."taskId"=t.id AND f."eventId"=a.id
      AND f.request#>>'{binding,taskId}'=t.id::text
      AND f.request#>>'{change,action}'='bind_run' AND f.request#>>'{change,runId}'=a."runId"::text
      AND f.result#>>'{task,id}'=t.id::text AND f.result#>>'{task,attemptId}'=a.id::text
      AND f.result#>>'{task,sourceEventId}'=e.id::text AND f.result#>>'{task,stage}'='execute'
      AND f.result#>>'{task,userId}'=t."userId" AND f.result#>>'{task,botId}'=t."botId"::text
      AND f.result#>>'{task,issueId}'=t."issueId"::text AND f.result#>>'{task,workspaceId}'=t."workspaceId"::text
    LEFT JOIN agent_runs r ON r.id=a."runId" AND r.kind='implement'
      AND r."userId"=t."userId" AND r."workspaceId"=t."workspaceId" AND r."issueId"=t."issueId"
    LEFT JOIN threads thread ON thread.id=r.thread_id AND thread.kind='work'
      AND thread.owner_id=r."userId" AND thread.workspace_id=r."workspaceId" AND thread.issue_id=r."issueId"
  )`;
const oneSource = '(SELECT count(*) FROM source e WHERE e."messageId"=p."messageId")=1';

export interface FactoryHistoryCandidate {
  messageId: string;
  threadId: string;
  factoryTaskId: string;
}

type HistoryScope = { userId: string; botId: string; workspaceId: string };
type PresentedItem = Pick<ChatItem, 'id' | 'from' | 'pending' | 'stopped' | 'welcome' | 'failure' | 'text' | 'images'>;

// The existing older-page action caps its rendered collection at 200.
const MAX_HISTORY_ITEMS = 200;
const storedMessageId = z.uuid();
const displayedPhotoCount = z.number().int().min(1).max(MAX_USER_IMAGES);

function presentedMessages(items: readonly PresentedItem[]) {
  if (items.length > MAX_HISTORY_ITEMS) return [];
  const messages = new Map<string, number>();
  for (const item of items) {
    if (item.from === 'event' || item.pending || item.stopped || item.welcome || item.failure) continue;
    const text = item.text.trim();
    if (item.from === 'coordinator' && text === QUIET_REPLY) continue;
    const id = storedMessageId.safeParse(item.id);
    if (!id.success) continue;
    const messageId = id.data.toLowerCase();
    if (text) {
      if (!messages.has(messageId)) messages.set(messageId,0);
      continue;
    }
    // Only an already-presented person's photo can stand in place of words.
    const photos = displayedPhotoCount.safeParse(item.from === 'person' ? item.images : undefined);
    if (photos.success) messages.set(messageId,photos.data);
  }
  return [...messages];
}

/** Internal candidates only. Do not serialize before the canonical Factory
 * reader confirms each task under the same full session and selected tenant.
 * Filter conflicts here, before current task authorization can remove a rival.
 * Keep exact binds with missing runs or threads in the conflict set. */
export async function readFactoryHistoryCandidates(
  tx: Pick<PoolClient, 'query'>,
  scope: HistoryScope,
  items: readonly PresentedItem[],
): Promise<FactoryHistoryCandidate[]> {
  const messages = presentedMessages(items);
  if (!messages.length) return [];
  const ids = messages.map(([id]) => id);
  const photos = messages.filter(([,count]) => count > 0);
  const { rows } = await tx.query<FactoryHistoryCandidate>(`${historyPlacements(photos.length > 0)}
    SELECT DISTINCT p."messageId",p."taskId" AS "factoryTaskId",p."threadId" FROM placements p
    WHERE p."threadId" IS NOT NULL AND ${oneSource} AND NOT EXISTS (
      SELECT 1 FROM placements other WHERE other."messageId"=p."messageId"
        AND (other."taskId"<>p."taskId" OR other."threadId" IS DISTINCT FROM p."threadId"))`,
  [ids,scope.userId,scope.botId,scope.workspaceId,...(photos.length ? [Object.fromEntries(photos)] : [])]);
  return rows;
}

export type FactoryHistoryPlacement = Pick<FactoryHistoryCandidate, 'factoryTaskId' | 'threadId'>;
type FactoryHistoryStore = Pick<ReturnType<typeof createFactoryStore>, 'readTask'>;

// The canonical reader may need separate issue and source checks per task.
// Preserve the whole old page without links rather than picking a partial batch.
const MAX_HISTORY_TASK_READS = 12;

/** The caller holds the verified human's canonical Factory Workspace boundary
 * and its APP read snapshot. A missing Task does not authorize another pair. */
export async function readAuthorizedFactoryHistoryLinks(
  tx: PoolClient,
  store: FactoryHistoryStore,
  scope: HistoryScope,
  items: readonly PresentedItem[],
): Promise<Record<string, FactoryHistoryPlacement>> {
  const candidates = await readFactoryHistoryCandidates(tx,scope,items);
  const taskIds = [...new Set(candidates.map(candidate => candidate.factoryTaskId))];
  if (taskIds.length > MAX_HISTORY_TASK_READS) return {};
  const admitted = new Set<string>();
  for (const taskId of taskIds) {
    try {
      const task = await store.readTask(tx,scope.userId,taskId);
      if (task.id === taskId && task.userId === scope.userId && task.workspaceId === scope.workspaceId && task.botId === scope.botId)
        admitted.add(taskId);
    } catch (error) {
      if (!(error instanceof FactoryError) || error.code !== 'factoryNotFound') throw error;
    }
  }
  const links: Record<string, FactoryHistoryPlacement> = {};
  for (const {messageId,factoryTaskId,threadId} of candidates)
    if (admitted.has(factoryTaskId)) links[messageId] = {factoryTaskId,threadId};
  return links;
}
