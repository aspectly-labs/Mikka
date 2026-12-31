import chineseMessages from '@/messages/zh-CN.json';
import englishMessages from '@/messages/en.json';
import { drizzle } from 'drizzle-orm/node-postgres';
import { recordCoordinatorEvent } from '../coordinator-event-store';
import { artifactSubmittedEvent } from '../coordinator-events';
import { createHash, randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { criterionVerificationStatus, runCriterion, runVisualEvidence, type RunCriterion } from '@mikka/protocol/run';
import { artifactStorage, putArtifactObject } from '../artifacts/storage';
import { artifactChanged } from '../live/artifacts';
import { executionIdentityForRun } from '../execution-identity';
import { resolveAppOrigin } from '../auth-config';
import { withBasePath } from '../base-path';
import { redactFactoryCheckText } from './checks';
import type { FactoryTask } from './store';
import { approvedPlanCriteria, readApprovedSpecification } from './spec-evidence';
import type { FactoryAcceptanceMedia } from './public-flow';
import { runtimeEnv } from '@/lib/env/server';

type Report = { summary: string; criteria: RunCriterion[]; filesChanged: string[]; verify: { status?: string; command?: string; output?: string }; reviewVerdict?: string; visualEvidence?: unknown };
type Source = { id: string; candidateId: string; sha: string | null; report: Report; approvedCriteria?: ReturnType<typeof approvedPlanCriteria>; author: string; title: string; locale: string; pullRequest: { url: string; additions?: number; deletions?: number } | null };
/** Narrow JSON paths, bounded arrays and excerpts: never read a whole run/snapshot. */
const excerpt = (expression: string, length: number) => `CASE WHEN length(${expression})>${length} THEN left(${expression},${length}) || ' […]' ELSE ${expression} END`;
const projection = (alias: string) => `jsonb_build_object(
  'summary',${excerpt(`${alias}.report->>'summary'`,2000)},
  'filesChanged',COALESCE((SELECT jsonb_agg(${excerpt('file',300)}) FROM (SELECT value AS file FROM jsonb_array_elements_text(COALESCE(${alias}.report->'filesChanged','[]')) LIMIT 100) files),'[]'),
  'criteria',COALESCE((SELECT jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
    'criterionId',entry->>'criterionId','text',${excerpt("entry->>'text'",2000)},'passed',entry->'passed','status',entry->>'status',
    'reason',${excerpt("entry->>'reason'",1000)},'resolution',${excerpt("entry->>'resolution'",1000)},'evidence',${excerpt("entry->>'evidence'",2000)},
    'command',${excerpt("entry->>'command'",500)},'exitCode',entry->'exitCode'))) FROM (SELECT value AS entry FROM jsonb_array_elements(COALESCE(${alias}.report->'criteria','[]')) LIMIT 200) criteria),'[]'),
  'verify',jsonb_build_object('status',${alias}.report->'verify'->>'status','command',${excerpt(`${alias}.report->'verify'->>'command'`,500)},'output',${excerpt(`${alias}.report->'verify'->>'output'`,2000)}),
  'visualEvidence',COALESCE((SELECT jsonb_agg(jsonb_build_object('captureId',entry->>'captureId','publicSafe',entry->'publicSafe')) FROM (SELECT value AS entry FROM jsonb_array_elements(COALESCE(${alias}.report->'visualEvidence','[]')) LIMIT 40) captures),'[]'),
  'reviewVerdict',${alias}.report->>'reviewVerdict')`;
const plain = (value: string) => redactFactoryCheckText(value).replace(/[\\`*_{}[\]<>#]/g, '\\$&');
function bounded(value: unknown, bytes = 2000) {
  if (typeof value !== 'string') return '';
  const safe = redactFactoryCheckText(value), encoded = Buffer.from(safe);
  return encoded.length <= bytes ? safe : encoded.subarray(0, bytes - 12).toString('utf8') + '\n[…]';
}
function block(value: string) {
  if (!value) return '';
  const runs = (pattern: RegExp) => Math.max(2,...(value.match(pattern) ?? []).map(text => text.length));
  const ticks = runs(/`+/g), tildes = runs(/~+/g);
  const fence = ticks <= tildes ? '`'.repeat(ticks + 1) : '~'.repeat(tildes + 1);
  return `\n\n${fence}text\n${value}\n${fence}\n`;
}
const safePr = (value: string | undefined) => value && /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+$/.test(value) ? value : null;

type Review = { candidateId: string | null; report: Report };
type Subject = Pick<RunCriterion, 'criterionId' | 'text'>;
function group<T extends Subject>(criterion: T) {
  return { criterion, implementation: [] as RunCriterion[], review: [] as RunCriterion[] };
}

/** Only the approved plan defines required observations. Bind both reports
 * independently so duplicates cannot verify another item or erase a finding. */
function reportCriteria(source: Source, review: Review | null) {
  const copy = (source.locale === 'en' ? englishMessages : chineseMessages).FactoryFlow.report;
  const approved = (source.approvedCriteria ?? []).map(group);
  const byId = new Map(approved.map(entry => [entry.criterion.criterionId, entry]));
  const byText = Map.groupBy(approved, entry => entry.criterion.text);
  const extra: ReturnType<typeof group>[] = [];
  const unmatched: { author: 'implementation' | 'review'; observation: RunCriterion }[] = [];
  const findings: { observation: RunCriterion; resolution?: string }[] = [];
  const current = review?.candidateId === source.candidateId;

  for (const author of ['implementation', 'review'] as const) {
    const report = author === 'implementation' ? source.report : review?.report;
    for (const value of report?.criteria.slice(0, 200) ?? []) {
      const parsed = runCriterion.safeParse(value);
      if (!parsed.success) continue;
      const observation = parsed.data;
      const id = observation.criterionId, text = observation.text?.trim();
      const named = text ? byText.get(text) : undefined;
      const target = id ? byId.get(id) : named?.length === 1 ? named[0] : undefined;
      const match = !text || text === target?.criterion.text ? target : undefined;
      const prior = match ?? (author === 'review' ? extra.find(({ criterion }) => id && criterion.criterionId
        ? criterion.criterionId === id : text && criterion.text?.trim() === text) : undefined);
      if (author === 'review') {
        if (!observation.passed) findings.push({ observation, resolution: prior?.implementation.find(item => item.resolution)?.resolution });
        if (!current) continue;
      }
      // A contradictory or ambiguous claim is visible but adds no verified count.
      if (!match && observation.passed && (target || named)) {
        unmatched.push({ author, observation });
        continue;
      }
      if (author === 'review' && observation.passed && !match) continue;
      const entry = prior ?? group(observation);
      entry[author].push(observation);
      if (!prior) extra.push(entry);
    }
    if (author === 'implementation' && !approved.length && !extra.length) extra.push(group({ text: copy.observations }));
  }
  const entries = [...approved, ...extra].map(({ criterion, implementation, review }, index) => {
    const required = index < approved.length;
    const missingImplementation = !implementation.length && (required || !review.length);
    const missingReview = required && current && !review.length;
    // Outside the approved plan, keep the existing latest-finding semantics.
    const observations = required ? [...implementation, ...review] : review.length ? review.slice(-1) : implementation;
    const statuses = observations.map(criterionVerificationStatus);
    const status = statuses.includes('failed') ? 'failed'
      : missingImplementation || missingReview || statuses.includes('unverified') ? 'unverified' : 'passed';
    const id = criterion.criterionId;
    const key = id && (required || !byId.has(id)) ? id : `criterion-${index + 1}`;
    return { criterion, implementation, review, index, key, status, missingImplementation, missingReview } as const;
  });
  return { entries, unmatched, findings };
}

/** All claims come from the implementation/review report; host provenance is shown separately. */
export function acceptanceMarkdown(source: Source, review: Review | null, captures: FactoryAcceptanceMedia[]) {
  const messages = (source.locale === 'en' ? englishMessages : chineseMessages).FactoryFlow;
  const copy = messages.report;
  const { entries, unmatched, findings } = reportCriteria(source, review);
  const media = captures.map(capture => {
    if (capture.criterion || capture.appliesToCurrentCandidate === false) return capture;
    const author = capture.runId === source.id ? 'implementation' : 'review';
    const match = entries.find(entry => entry[author].some(value => value.evidence?.includes(capture.captureId)));
    return match ? { ...capture, criterion: match.key } : capture;
  });
  const counts = { passed: 0, failed: 0, unverified: 0 };
  for (const { status } of entries) counts[status]++;
  const ordered = entries.toSorted((a, b) => Number(b.status === 'unverified') - Number(a.status === 'unverified'));
  const parts = [`# ${messages.acceptance} · ${plain(source.title)}`, plain(bounded(source.report.summary,4000))];
  const shownCaptures = new Set<string>();
  const captureMarkup = (capture: FactoryAcceptanceMedia) => {
    if (shownCaptures.size >= 40 || shownCaptures.has(capture.captureId)) return '';
    shownCaptures.add(capture.captureId);
    return capture.kind === 'image' ? `![${plain(bounded(capture.title,800))}](${capture.url})`
      : `[${copy.recording}: ${plain(bounded(capture.title,800))}](${capture.url})`;
  };
  // The plan adds up to 200 headings. Bound the observations separately:
  // all 400 may belong to a single criterion.
  const observations = entries.reduce((n, entry) => n + entry.implementation.length + entry.review.length, unmatched.length);
  const perHeading = Math.min(6000, Math.floor(75000 / (entries.length + unmatched.length)));
  const perObservation = Math.min(8500, Math.floor(210000 / Math.max(1, observations)));
  const labels = copy.status;
  const show = (value: RunCriterion, author: 'implementation' | 'review', label = true) => {
    const template = author === 'review' ? copy.reviewObservation : copy.implementationObservation;
    if (label) parts.push(template.replace('{status}', () => labels[criterionVerificationStatus(value)]));
    if (value.reason) parts.push(plain(bounded(value.reason, Math.floor(perObservation * .25))));
    if (value.command) parts.push(block(bounded(`${value.command}\n${copy.exit}: ${value.exitCode ?? copy.unrecorded}`, Math.floor(perObservation * .15))));
    if (value.evidence) parts.push(block(bounded(value.evidence, Math.floor(perObservation * .35))));
    if (author === 'implementation' && value.resolution) parts.push(`${copy.implementationResolution}: ${plain(bounded(value.resolution, Math.floor(perObservation * .25)))}`);
  };
  for (const { criterion, index, key, status, implementation, review, missingImplementation, missingReview } of ordered) {
    parts.push(`## ${index + 1}. ${plain(bounded(criterion.text ?? criterion.criterionId ?? '', perHeading))} · ${labels[status]}`);
    if (missingImplementation) parts.push(copy.missingObservations);
    if (missingReview) parts.push(copy.reviewObservation.replace('{status}', copy.unrecorded));
    for (const value of review) show(value, 'review');
    for (const value of implementation) show(value, 'implementation', missingReview || !!review.length || implementation.length > 1);
    for (const capture of media.filter(item => item.criterion === key)) parts.push(captureMarkup(capture));
  }
  if (review) {
    parts.push(`## ${copy.review}`, plain(bounded(review.report.summary,4000)));
    if (review.candidateId !== source.candidateId) parts.push(copy.priorReview);
    const findingBudget = Math.min(2000,Math.floor(70000 / Math.max(1,findings.length)));
    for (const { observation: finding, resolution } of findings) {
      parts.push(`### ${plain(bounded(finding.text ?? finding.criterionId ?? '',Math.floor(findingBudget / 4)))}`);
      if (finding.reason) parts.push(plain(bounded(finding.reason,Math.floor(findingBudget / 4))));
      if (finding.evidence?.trim()) parts.push(block(bounded(finding.evidence,Math.floor(findingBudget / 4))));
      parts.push(resolution ? plain(bounded(resolution,Math.floor(findingBudget / 4))) : copy.resolutionMissing);
    }
  }
  const extra = media.filter(item => !item.criterion);
  if (extra.length || unmatched.length) {
    parts.push(`## ${copy.additionalObservations}`);
    for (const { author, observation } of unmatched) {
      parts.push(`### ${plain(bounded(observation.text ?? observation.criterionId ?? '', perHeading))}`);
      show(observation, author);
    }
    for (const capture of extra) parts.push(captureMarkup(capture));
  }
  parts.push(`## ${copy.changes}`);
  const pr = safePr(source.pullRequest?.url);
  if (pr) parts.push(`[${copy.prDiff}](${pr}/files)`);
  const additions = source.pullRequest?.additions, deletions = source.pullRequest?.deletions;
  if (Number.isSafeInteger(additions) && Number.isSafeInteger(deletions)) parts.push(`+${additions} / −${deletions}`);
  else parts.push(copy.lineCountsMissing);
  parts.push(block(source.report.filesChanged.slice(0,100).map(file => bounded(file,300)).join('\n')));
  parts.push(`${copy.run}: ${source.id}\n\n${copy.candidate}: ${source.candidateId}${source.sha ? `\n\nSHA: ${source.sha}` : ''}`);
  return { content: parts.filter(Boolean).join('\n\n'), counts, media };
}

/** Runs only for a completed implementation/review; one Artifact is versioned across repairs. */
export async function syncFactoryAcceptanceArtifact(tx: PoolClient, task: FactoryTask) {
  if (!task.candidateId || !((task.stage === 'execute' && task.status === 'passed') || (task.stage === 'review' && ['passed','failed'].includes(task.status)) || task.stage === 'approval')) return;
  const { rows: [source] } = await tx.query<Source>(`SELECT r.id,c.id AS "candidateId",c.sha,${projection('r')} AS report,
    left(a.name,200) AS author,left(i.title,200) AS title,COALESCE(settings.locale,'zh-CN') AS locale,
    CASE WHEN p."pullRequest" IS NULL THEN NULL ELSE jsonb_build_object('url',left(p."pullRequest"->>'url',2000),'additions',p."pullRequest"->'additions','deletions',p."pullRequest"->'deletions') END AS "pullRequest"
    FROM factory_candidates c JOIN agent_runs r ON r.id=c."runId" AND r."userId"=$3 AND r."issueId"=$4
    JOIN agents a ON a.id=r."agentId" JOIN issues i ON i.id=r."issueId"
    LEFT JOIN attention_settings settings ON settings."userId"=$3 LEFT JOIN run_publications p ON p."runId"=r.id AND p."userId"=$3
    WHERE c.id=$1 AND c."taskId"=$2 AND r.status='succeeded' AND r."stopReason"='submitted' LIMIT 1`, [task.candidateId,task.id,task.userId,task.issueId]);
  if (!source) return;
  const plan = await readApprovedSpecification(tx, task);
  if (plan) {
    // Shared reports can name the approved plan, never a private thread.
    source.title = plan.title || source.title;
    source.approvedCriteria = approvedPlanCriteria(plan);
  }
  const { rows: [review] } = await tx.query<{ id: string; candidateId: string | null; report: Report }>(`SELECT r.id,a."candidateId",${projection('r')} AS report FROM factory_attempts a JOIN agent_runs r ON r.id=a."runId" AND r."userId"=$2 AND r."issueId"=$3
    WHERE a."taskId"=$1 AND a.stage='review' AND a.status IN ('passed','failed') ORDER BY a.position DESC LIMIT 1`,[task.id,task.userId,task.issueId]);
  const runIds = [source.id,...(review ? [review.id] : [])];
  const declared = runVisualEvidence.safeParse(source.report.visualEvidence);
  const publicCaptureIds = declared.success ? declared.data.map(ref => ref.captureId) : [];
  // Every capture explicitly selected for the PR must also appear here, even
  // when exploratory screenshots would otherwise exhaust the report limit.
  const { rows: captures } = await tx.query<{ id: string; kind: 'image' | 'video'; title: string; runId: string; contentType: string; size: number; durationMs: number | null }>(`SELECT id,kind,left(title,200) AS title,"runId","contentType",size,"durationMs" FROM run_captures WHERE "userId"=$1 AND "runId"=ANY($2::uuid[]) AND ("issueId" IS NULL OR "issueId"=$5) AND status='ready' ORDER BY CASE WHEN "runId"=$3 AND id=ANY($4::uuid[]) THEN 0 ELSE 1 END,"createdAt",id LIMIT 40`,[task.userId,runIds,source.id,publicCaptureIds,task.issueId]);
  const origin = resolveAppOrigin(runtimeEnv());
  const media: FactoryAcceptanceMedia[] = captures.map(capture => {
    return { captureId: capture.id, kind: capture.kind, title: redactFactoryCheckText(capture.title), runId: capture.runId,
      contentType: capture.contentType, size: capture.size, durationMs: capture.durationMs,
      candidateId: capture.runId === source.id ? source.candidateId : review?.candidateId ?? undefined,
      appliesToCurrentCandidate: capture.runId === source.id || review?.candidateId === source.candidateId,
      criterion: null,
      url: origin ? new URL(withBasePath(`/api/captures/${capture.id}`),origin).href : withBasePath(`/api/captures/${capture.id}`) };
  });
  const rendered = acceptanceMarkdown(source,review ?? null,media), hash = createHash('sha256').update(rendered.content).digest('hex');
  const { rows: [existing] } = await tx.query('SELECT f."artifactId",f.sha256,a."latestVersion" FROM factory_acceptance_artifacts f JOIN artifacts a ON a.id=f."artifactId" AND a."userId"=$2 WHERE f."taskId"=$1 FOR UPDATE OF a',[task.id,task.userId]);
  if (existing?.sha256 === hash) return;
  const identity = await executionIdentityForRun(tx,source.id,task.userId);
  const artifactId = existing?.artifactId ?? randomUUID(), version = (existing?.latestVersion ?? 0) + 1;
  const title = `${(source.locale === 'en' ? englishMessages : chineseMessages).FactoryFlow.acceptance} · ${redactFactoryCheckText(source.title)}`.slice(0,200);
  const storage = artifactStorage(), storageKey = `${task.userId}/${artifactId}/v${version}-${hash.slice(0,12)}.md`;
  // Immutable bytes precede their committed metadata, exactly like submitArtifact.
  if (storage === 'r2') await putArtifactObject(storageKey,rendered.content,'text/markdown; charset=utf-8');
  if (existing) await tx.query('UPDATE artifacts SET title=$2,"latestVersion"=$3,"updatedAt"=now() WHERE id=$1',[artifactId,title,version]);
  else await tx.query('INSERT INTO artifacts (id,"userId",kind,title,"runId","issueId") VALUES ($1,$2,\'markdown\',$3,$4,$5)',[artifactId,task.userId,title,source.id,task.issueId]);
  await tx.query('INSERT INTO artifact_versions (id,"artifactId",version,"storageKey","inlineContent",sha256,size,"authorName","executionIdentity") VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)',
    [randomUUID(),artifactId,version,storageKey,storage === 'inline' ? rendered.content : null,hash,Buffer.byteLength(rendered.content),source.author,identity ? JSON.stringify(identity) : null]);
  await tx.query(`INSERT INTO factory_acceptance_artifacts ("taskId","artifactId","candidateId","runId",sha256,media,counts) VALUES ($1,$2,$3,$4,$5,$6,$7)
    ON CONFLICT ("taskId") DO UPDATE SET "candidateId"=excluded."candidateId","runId"=excluded."runId",sha256=excluded.sha256,media=excluded.media,counts=excluded.counts,"updatedAt"=now()`,
    [task.id,artifactId,task.candidateId,source.id,hash,JSON.stringify(rendered.media),JSON.stringify(rendered.counts)]);
  await recordCoordinatorEvent(drizzle(tx),artifactSubmittedEvent({ userId: task.userId, botId: task.botId, runId: source.id, issueId: task.issueId, authorName: source.author },
    { artifactId,version,title,kind:'markdown' }));
  await artifactChanged(tx,task.userId,artifactId);
}
