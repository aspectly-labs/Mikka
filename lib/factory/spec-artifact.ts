import chineseMessages from '@/messages/zh-CN.json';
import englishMessages from '@/messages/en.json';
import { createHash, randomUUID } from 'node:crypto';
import { drizzle } from 'drizzle-orm/node-postgres';
import type { PoolClient } from 'pg';
import { cleanTitle } from '../artifacts/limits';
import { artifactStorage, putArtifactObject } from '../artifacts/storage';
import { recordCoordinatorEvent } from '../coordinator-event-store';
import { artifactSubmittedEvent } from '../coordinator-events';
import { executionIdentityForRun } from '../execution-identity';
import { artifactChanged } from '../live/artifacts';
import { FactoryError } from './contract';
import { factoryEventId } from './event-id';
import { maskFactoryNote } from './note-mask';
import { readFactorySpecEvidence } from './spec-evidence';
import type { FactoryTask } from './store';

interface FactorySpecArtifactRef { artifactId: string; version: number; runId: string; sha256: string }

function bounded(value: string, bytes: number): string {
  const text = maskFactoryNote(value), encoded = Buffer.from(text);
  return encoded.length <= bytes ? text : encoded.subarray(0, bytes - 12).toString('utf8') + '\n[…]';
}
const plain = (value: string) => value.replace(/[\\`*_{}[\]<>#]/g, '\\$&');
type FactorySpecSource = NonNullable<Awaited<ReturnType<typeof readFactorySpecEvidence>>>;

/** Archive the same masked plan and criteria shown for approval. The origin
 * run stays on the immutable reference, outside the human-facing document. */
function factorySpecMarkdown({ plan, issueTitle, locale }: FactorySpecSource): { title: string; content: string } {
  const messages = locale === 'en' ? englishMessages : chineseMessages;
  const title = cleanTitle(`${messages.FactoryFlow.stages.spec} · ${plan.title ?? issueTitle}`);
  const parts = [`# ${plain(bounded(plan.title ?? issueTitle, 2000))}`];
  if (plan.summary) parts.push(plain(bounded(plan.summary, 40_000)));
  // Approved plans fit in full. Preserve all headings under the 1MB Artifact
  // cap with explicit truncation markers on larger non-dispatchable plans.
  const count = [...plan.sections, ...plan.criteria].reduce((n, group) => n + group.items.length, 0);
  const itemBudget = plan.digest ? 8000 : Math.min(8000, Math.floor(250_000 / Math.max(count, 1)));
  function append(groups: typeof plan.sections, level: string) {
    for (const section of groups) {
      parts.push(`${level} ${plain(bounded(section.heading, plan.digest ? 2000 : 800))}`);
      parts.push(section.items.map(item => `- ${plain(bounded(item, itemBudget)).replaceAll('\n', '\n  ')}`).join('\n'));
    }
  }
  append(plan.sections, '##');
  if (plan.criteria.length) {
    parts.push(`## ${messages.FactoryAcceptance.criteria}`);
    append(plan.criteria, '###');
  }
  return { title, content: parts.join('\n\n') };
}

/** Publish one immutable plan inside the attempt's locked completion transaction. */
export async function syncFactorySpecArtifact(tx: PoolClient, task: FactoryTask): Promise<FactorySpecArtifactRef | null> {
  if (task.stage !== 'spec' || task.status !== 'passed') return null;
  // Reuse the account deletion barrier on the caller's transaction, before any
  // object upload. The Artifact INSERT trigger would run too late, after PUT.
  // Lock/statement failures propagate so deletion races cannot become late writes.
  await tx.query('SELECT mikka_account_assert_writable($1)', [task.userId]);
  const source = await readFactorySpecEvidence(tx, task, 'artifact');
  if (!source) return null;
  const artifactId = factoryEventId('spec-artifact', `${task.id}:${task.attemptId}`);
  const { rows: [existing] } = await tx.query<{ userId: string; workspaceId: string | null; issueId: string | null; runId: string | null; kind: string; sha256: string | null }>(
    `SELECT a."userId",a."workspaceId",a."issueId",a."runId",a.kind,v.sha256 FROM artifacts a
      LEFT JOIN artifact_versions v ON v."artifactId"=a.id AND v.version=1 WHERE a.id=$1 FOR UPDATE OF a`, [artifactId]);
  let hash: string;
  if (existing) {
    if (existing.workspaceId !== task.workspaceId) throw new FactoryError('factoryNotFound');
    if (existing.userId !== task.userId || existing.issueId !== task.issueId || existing.runId !== source.plan.runId ||
        existing.kind !== 'markdown' || !existing.sha256) throw new FactoryError('factoryArtifactMissing');
    hash = existing.sha256;
  } else {
    const identity = await executionIdentityForRun(tx, source.plan.runId, task.userId);
    const rendered = factorySpecMarkdown(source);
    hash = createHash('sha256').update(rendered.content).digest('hex');
    const storage = artifactStorage(), storageKey = `${task.userId}/${artifactId}/v1-${hash.slice(0, 12)}.md`;
    if (storage === 'r2') await putArtifactObject(storageKey, rendered.content, 'text/markdown; charset=utf-8');
    const authorName = maskFactoryNote(source.author);
    await tx.query(`INSERT INTO artifacts (id,"userId","workspaceId",kind,title,"runId","issueId") VALUES ($1,$2,$6,'markdown',$3,$4,$5)`,
      [artifactId, task.userId, rendered.title, source.plan.runId, task.issueId, task.workspaceId]);
    await tx.query(`INSERT INTO artifact_versions (id,"artifactId",version,"storageKey","inlineContent",sha256,size,"authorName","executionIdentity")
      VALUES ($1,$2,1,$3,$4,$5,$6,$7,$8)`, [randomUUID(), artifactId, storageKey, storage === 'inline' ? rendered.content : null,
      hash, Buffer.byteLength(rendered.content), authorName, identity ? JSON.stringify(identity) : null]);
    await recordCoordinatorEvent(drizzle(tx), artifactSubmittedEvent({ userId: task.userId, botId: task.botId, runId: source.plan.runId,
      issueId: task.issueId, authorName }, { artifactId, version: 1, title: rendered.title, kind: 'markdown' }));
    await artifactChanged(tx, task.userId, artifactId);
  }
  const ref: FactorySpecArtifactRef = { artifactId, version: 1, runId: source.plan.runId, sha256: hash };
  await tx.query(`UPDATE factory_attempts SET output=jsonb_set(output,'{specArtifact}',$3::jsonb,true)
    WHERE id=$1 AND "taskId"=$2 AND output->'specArtifact' IS DISTINCT FROM $3::jsonb`, [task.attemptId, task.id, JSON.stringify(ref)]);
  return ref;
}
