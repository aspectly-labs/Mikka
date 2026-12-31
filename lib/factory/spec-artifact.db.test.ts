import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import test from 'node:test';
import { Pool, type PoolClient } from 'pg';
import { orderMigrations } from '../../scripts/migration-order.mjs';
import { assertE2eTarget, disposableDatabase } from '../../tests/helpers/e2e-target.mjs';
import { createTestDatabase, dropTestDatabase } from '../../tests/support/drop-test-database';
import { ownLiveRuntime } from '../../tests/support/live-runtime';
import { seedFixtureWorkspace } from '../../tests/helpers/task-workspace';
import { bindFixtureWorkspaceDatabase } from '../../tests/helpers/workspace-database';
import { freezeWorkerDefinition } from '../agent-kit/worker';
import { executionIdentityForRun, freezeExecutionIdentity } from '../execution-identity';
import { GovernanceError } from '../governance/errors';
import { createFactoryStore, type FactoryTask } from './store';
import { factoryBinding } from './dispatch';
import { syncFactoryPresentation } from './stage-progress';
import { syncFactorySpecArtifact } from './spec-artifact';
import { ARTIFACT_MAX_BYTES } from '../artifacts/limits';

const base = process.env.E2E_DATABASE_URL;
const required = process.env.REQUIRE_DB === '1' || (process.env.CI === 'true' && process.env.GITHUB_ACTIONS === 'true');
if (required) assert.ok(base && disposableDatabase(), 'isolated E2E_DATABASE_URL is required');

test('spec Artifact: real PG completion, immutable replay, concurrent writes and owner/run/issue isolation', { skip: !base, timeout: 120_000 }, async t => {
  assert.ok(disposableDatabase(), 'all configured application databases must be disposable');
  const adminUrl = assertE2eTarget(base!);
  const live = await ownLiveRuntime(t);
  const admin = new Pool({ connectionString: adminUrl.toString(), max: 1 });
  const name = `spec_${randomUUID().replaceAll('-', '')}_e2e`;
  await createTestDatabase(admin, name, 'template0');
  const target = new URL(adminUrl); target.pathname = `/${name}`; assertE2eTarget(target.toString());
  const pool = new Pool({ connectionString: target.toString(), max: 5 });
  const closeWorkspace = await bindFixtureWorkspaceDatabase(pool);
  try {
    assert.equal((await pool.query('SHOW server_version_num')).rows[0].server_version_num.slice(0, 2), '17');
    const dir = new URL('../../drizzle/', import.meta.url);
    for (const file of orderMigrations((await readdir(dir)).filter(file => file.endsWith('.sql'))))
      await pool.query(await readFile(new URL(file, dir), 'utf8'));
    await pool.query(`INSERT INTO "user" (id,name,email,"emailVerified","createdAt","updatedAt") VALUES
      ('spec-owner','Fixture','spec-owner@example.invalid',true,now(),now()),
      ('spec-other','Other','spec-other@example.invalid',true,now(),now())`);
    const workspaceId = await seedFixtureWorkspace(pool, 'spec-owner');
    const deviceId = randomUUID(), agentId = randomUUID();
    await pool.query(`INSERT INTO devices (id,"ownerId",name,harnesses) VALUES ($1,'spec-owner','Fixture device','[]')`, [deviceId]);
    await pool.query(`INSERT INTO agents (id,"userId",name,harness) VALUES ($1,'spec-owner','Planner','codex')`, [agentId]);
    const authorize = async (owner: string, issueId: string, tx: Pick<PoolClient, 'query'>) =>
      (await tx.query('SELECT id FROM issues WHERE id=$1 AND "userId"=$2', [issueId, owner])).rowCount === 1;
    const store = createFactoryStore(pool, authorize, null, { onTransition: syncFactoryPresentation });
    const fixture = async (tenantId = workspaceId) => {
      const issueId = randomUUID(), sourceEventId = randomUUID(), runId = randomUUID();
      await pool.query(`INSERT INTO issues (id,"userId","workspaceId",title,content,status,priority) VALUES ($1,'spec-owner',$2,'Parser task','{}','todo','normal')`, [issueId, tenantId]);
      await pool.query(`INSERT INTO coordinator_events (id,"userId",kind,"dedupeKey",payload) VALUES ($1::uuid,'spec-owner','user_message',$1::uuid::text,'{"text":"Plan the parser change"}')`, [sourceEventId]);
      const routed = await store.route('spec-owner', { issueId, sourceEventId, eventId: randomUUID(), rationale: 'Plan first',
        missingInformation: [], missingPermissions: [], needsSpec: true });
      const report = { summary: 'Submitted the parser plan.', filesChanged: [], verify: { status: 'not_run' },
        plan: { specId: randomUUID(), spec: { title: 'Parser plan', summary: 'Keep the existing public API.',
          sections: [{ heading: 'Implementation', items: ['Change the parser token=synthetic-secret.', 'Retain workspace isolation.'] }] } } };
      await pool.query(`INSERT INTO agent_runs (id,"userId","agentId","deviceId","issueId",kind,status,prompt,"sessionId","stopReason",report)
        VALUES ($1,'spec-owner',$2,$3,$4,'plan','running','PRIVATE_PROMPT_NOT_A_SPEC','synthetic-session','submitted',$5)`,
        [runId, agentId, deviceId, issueId, JSON.stringify(report)]);
      const bound = await store.apply('spec-owner', factoryBinding(routed.task), randomUUID(), { action: 'bind_run', runId });
      await pool.query(`UPDATE agent_runs SET status='succeeded' WHERE id=$1`, [runId]);
      return { task: bound.task, runId, issueId, report };
    };
    const finish = async (task: FactoryTask, runId: string) => store.apply('spec-owner', factoryBinding(task), randomUUID(), {
      action: 'finish', status: 'passed', reason: 'The planner submitted its specification', output: { runId, retained: 'preserved' },
      evidence: [{ artifact: `run-report:${runId}`, kind: 'report', runId, sessionId: 'synthetic-session', candidateId: null,
        sha: null, environment: `device:${deviceId}`, recordedAt: new Date().toISOString() }],
    });
    const synchronize = async (task: FactoryTask) => {
      const tx = await pool.connect();
      try { await tx.query('BEGIN'); const ref = await syncFactorySpecArtifact(tx, task); await tx.query('COMMIT'); return ref; }
      catch (error) { await tx.query('ROLLBACK'); throw error; }
      finally { tx.release(); }
    };
    const first = await fixture();
    const completed = await finish(first.task, first.runId);
    const task = completed.task;
    const output = (await pool.query('SELECT output FROM factory_attempts WHERE id=$1', [task.attemptId])).rows[0].output;
    const ref = output.specArtifact;
    assert.ok(ref, 'the normal completion hook persists the plan reference');
    assert.deepEqual(Object.keys(ref).sort(), ['artifactId', 'runId', 'sha256', 'version']);
    assert.equal(ref.version, 1);
    assert.equal(ref.runId, first.runId);
    assert.equal(output.retained, 'preserved');
    assert.equal(output.requestEpoch, task.sourceEventId);
    const { rows: [saved] } = await pool.query(`SELECT a.*,v."inlineContent",v.sha256,v.size FROM artifacts a
      JOIN artifact_versions v ON v."artifactId"=a.id AND v.version=$2 WHERE a.id=$1`, [ref.artifactId, ref.version]);
    assert.equal(saved.userId, task.userId); assert.equal(saved.issueId, task.issueId); assert.equal(saved.runId, first.runId);
    assert.equal(saved.workspaceId, workspaceId);
    assert.equal(saved.sha256, createHash('sha256').update(saved.inlineContent).digest('hex'));
    assert.equal(saved.size, Buffer.byteLength(saved.inlineContent));
    assert.equal(saved.sha256, ref.sha256);
    assert.equal(saved.inlineContent.includes(first.runId), false);
    assert.match(saved.inlineContent, /Retain workspace isolation/);
    assert.doesNotMatch(saved.inlineContent, /synthetic-secret|PRIVATE_PROMPT_NOT_A_SPEC|synthetic-session/);
    assert.equal((await pool.query(`SELECT count(*)::int AS n FROM coordinator_events WHERE kind='artifact_submitted' AND "runId"=$1`, [first.runId])).rows[0].n, 1);

    await t.test('concurrent replays keep one immutable version and one submission event', async () => {
      const refs = await Promise.all(Array.from({ length: 8 }, () => synchronize(task)));
      refs.forEach(value => assert.deepEqual(value, ref));
      assert.equal((await pool.query('SELECT count(*)::int AS n FROM artifact_versions WHERE "artifactId"=$1', [ref.artifactId])).rows[0].n, 1);
      assert.equal((await pool.query(`SELECT count(*)::int AS n FROM coordinator_events WHERE kind='artifact_submitted' AND "runId"=$1`, [first.runId])).rows[0].n, 1);
    });

    await t.test('foreign owner, issue, attempt and mismatched session cannot write or point at another plan', async () => {
      const before = (await pool.query('SELECT count(*)::int AS n FROM artifacts')).rows[0].n;
      assert.equal(await synchronize({ ...task, userId: 'spec-other' }), null);
      assert.equal(await synchronize({ ...task, issueId: randomUUID() }), null);
      assert.equal(await synchronize({ ...task, attemptId: randomUUID() }), null);
      assert.equal(await synchronize({ ...task, workspaceId: randomUUID() }), null);
      assert.equal(await synchronize({ ...task, workspaceId: null }), null);
      await pool.query('UPDATE factory_attempts SET "sessionId"=$2 WHERE id=$1', [task.attemptId, 'wrong-session']);
      try { assert.equal(await synchronize(task), null); }
      finally { await pool.query('UPDATE factory_attempts SET "sessionId"=$2 WHERE id=$1', [task.attemptId, 'synthetic-session']); }
      assert.equal((await pool.query('SELECT count(*)::int AS n FROM artifacts')).rows[0].n, before);
      await assert.rejects(store.read('spec-other', task.id), { code: 'factoryNotFound' });
    });

    await t.test('an owner edit cannot replace the version linked as the completed spec', async () => {
      await pool.query(`INSERT INTO artifact_versions (id,"artifactId",version,"storageKey","inlineContent",sha256,size,"authorName")
        VALUES ($1,$2,2,'fixture/owner-edit','# Owner annotation',$3,18,'Owner')`, [randomUUID(), ref.artifactId, 'e'.repeat(64)]);
      await pool.query('UPDATE artifacts SET "latestVersion"=2,title=$2 WHERE id=$1', [ref.artifactId, 'Owner annotation']);
      assert.deepEqual(await synchronize(task), ref);
      const edited = (await pool.query('SELECT title,"latestVersion" FROM artifacts WHERE id=$1', [ref.artifactId])).rows[0];
      assert.deepEqual(edited, { title: 'Owner annotation', latestVersion: 2 });
      assert.equal((await pool.query('SELECT count(*)::int AS n FROM artifact_versions WHERE "artifactId"=$1', [ref.artifactId])).rows[0].n, 2);
    });

    await t.test('forged output reference is replaced without modifying the referenced foreign artifact', async () => {
      const foreignId = randomUUID();
      await pool.query(`INSERT INTO artifacts (id,"userId",kind,title) VALUES ($1,'spec-other','markdown','Foreign document')`, [foreignId]);
      await pool.query(`UPDATE factory_attempts SET output=jsonb_set(output,'{specArtifact}',$2::jsonb,true) WHERE id=$1`,
        [task.attemptId, JSON.stringify({ ...ref, artifactId: foreignId })]);
      assert.deepEqual(await synchronize(task), ref);
      assert.equal((await pool.query('SELECT title FROM artifacts WHERE id=$1', [foreignId])).rows[0].title, 'Foreign document');
    });

    await t.test('a rolled-back completion leaves no Artifact, version, event or output reference', async () => {
      const pending = await fixture();
      const tx = await pool.connect();
      let rolledBackArtifact: string | undefined;
      try {
        await tx.query('BEGIN');
        await tx.query(`UPDATE factory_attempts SET status='passed',"sessionId"='synthetic-session' WHERE id=$1`, [pending.task.attemptId]);
        const created = await syncFactorySpecArtifact(tx, { ...pending.task, status: 'passed' });
        assert.ok(created); rolledBackArtifact = created.artifactId;
        await tx.query('ROLLBACK');
      } finally { tx.release(); }
      assert.equal((await pool.query('SELECT id FROM artifacts WHERE id=$1', [rolledBackArtifact!])).rowCount, 0);
      assert.equal((await pool.query(`SELECT id FROM coordinator_events WHERE kind='artifact_submitted' AND "runId"=$1`, [pending.runId])).rowCount, 0);
      assert.equal((await pool.query('SELECT output FROM factory_attempts WHERE id=$1', [pending.task.attemptId])).rows[0].output.specArtifact, undefined);
      const committed = await finish(pending.task, pending.runId);
      const recovered = await synchronize(committed.task);
      assert.equal(recovered?.artifactId, rolledBackArtifact!, 'a retry reuses the same immutable object key');
    });

    const submit = async (summary: string, spec: unknown, split?: unknown) => {
      const plan = await fixture();
      plan.report.summary = summary;
      await pool.query('UPDATE agent_runs SET report=$2 WHERE id=$1', [plan.runId,
        JSON.stringify({ ...plan.report, plan: { ...plan.report.plan, spec, split } })]);
      await finish(plan.task, plan.runId);
      const result = await pool.query(`SELECT a.title,v."inlineContent" AS content
        FROM artifacts a JOIN artifact_versions v ON a.id=v."artifactId"
        WHERE a."runId"=$1 AND v.version=1`, [plan.runId]);
      assert.equal(result.rowCount, 1);
      return result.rows[0];
    };

    await t.test('the document includes all visible acceptance criteria without hidden commands', async () => {
      const document = await submit('Internal hand-in', {
        title: 'Parser plan', sections: [{ heading: 'Implementation', items: ['Change the parser.'] }],
      }, { issues: [{ key: 'parser', title: 'Compatibility', verifyCommand: 'private-verify',
        criteria: [{ body: 'Retain quoted commas.', checkCommand: 'private-check' },
          { body: 'Last example with password=synthetic-secret' }] }] });
      assert.match(document.content, /Compatibility[\s\S]+Retain quoted commas\.[\s\S]+Last example with password=\\\[REDACTED\\\]/);
      assert.doesNotMatch(document.content, /synthetic-secret|private-verify|private-check|Internal hand-in/);
    });

    await t.test('a summary-only submission saves the original text without inventing verification', async () => {
      const summary = '先保留现有 API。\n再补工作区权限测试。';
      const document = await submit(summary, null);
      assert.equal(document.title, '方案 · Parser task');
      assert.ok(document.content.includes(summary));
      assert.doesNotMatch(document.content, /已验证|Verified/);
    });

    await t.test('structured submissions honor locale and redact every displayed field', async () => {
      await pool.query(`INSERT INTO attention_settings("userId",locale) VALUES('spec-owner','en')
        ON CONFLICT ("userId") DO UPDATE SET locale='en'`);
      const document = await submit('Brief hand-in', {
        title: 'Parser plan API_TOKEN=secret-fixture', summary: 'Keep the existing grammar.',
        sections: [
          { heading: 'Scope', items: ['Retain the public interface.', 'password=private-fixture'] },
          { heading: 'Verification', items: ['Run the parser database tests.'] },
        ],
      });
      assert.equal(document.title, 'Specification · Parser plan API_TOKEN=[REDACTED]');
      assert.match(document.content, /Keep the existing grammar/);
      assert.match(document.content, /## Scope/);
      assert.match(document.content, /- Retain the public interface/);
      assert.match(document.content, /Run the parser database tests/);
      assert.doesNotMatch(JSON.stringify(document), /secret-fixture|private-fixture|Brief hand-in/);
    });

    await t.test('large submitted plans preserve every section under the Markdown byte limit', async () => {
      const { content } = await submit('', {
        title: 'Large plan', summary: '\\'.repeat(4000),
        sections: Array.from({ length: 30 }, (_, index) => ({
          heading: `Section ${index}`, items: Array.from({ length: 50 }, (_, item) => `${item}: ` + '\\'.repeat(1980)),
        })),
      });
      assert.ok(Buffer.byteLength(content) < ARTIFACT_MAX_BYTES.markdown);
      assert.equal((content.match(/^## Section /gm) ?? []).length, 30);
      assert.equal((content.match(/^- /gm) ?? []).length, 1500);
      assert.ok(content.includes('…'));
    });

    await t.test('completion rechecks revoked provider access and rolls back failed publication', async () => {
      const { createRequestDatabaseScope } = await import('../db/request-scope');
      const { sealSecret } = await import('../secrets/crypto');
      // Enterprise reads both stores. Bind the canonical APP request scope to
      // this owned database without holding an APP connection ahead of WS.
      const requestScope = createRequestDatabaseScope(target.toString());
      try { await requestScope.run(async () => {
        const denied = await fixture(await seedFixtureWorkspace(pool, 'spec-owner', 'team'));
        const allowed = await fixture();
        const organizationId = randomUUID(), keyId = randomUUID();
        assert.ok(denied.task.workspaceId);
        await pool.query(`INSERT INTO mikka_organizations(id,name,"createdBy") VALUES($1,'Plan provider policy','spec-owner')`, [organizationId]);
        await pool.query(`INSERT INTO mikka_organization_members("organizationId","userId",role,name,email)
          VALUES($1,'spec-owner','owner','Fixture','spec-owner@example.invalid')`, [organizationId]);
        await pool.query('INSERT INTO mikka_organization_workspaces("workspaceId","organizationId") VALUES($1,$2)', [denied.task.workspaceId, organizationId]);
        await pool.query(`INSERT INTO mikka_organization_resource_policies("organizationId","allowedModelProviders") VALUES($1,'["api-key"]')`, [organizationId]);
        const sealed = sealSecret('synthetic-plan-key-never-sent-to-a-provider', ['model_api_key', keyId, 'spec-owner'].join('\0'),
          { WORKSPACE_SECRETS_KEY: randomBytes(32).toString('hex') });
        await pool.query(`INSERT INTO model_api_keys(id,"ownerId",provider,protocol,ciphertext,iv,"keyVersion",last4,models)
          VALUES($1,'spec-owner','openai','openai',$2,$3,$4,'test','["example-model"]')`, [keyId, sealed.ciphertext, sealed.iv, sealed.keyVersion]);
        const definition = freezeWorkerDefinition({ harness: 'codex', instructions: 'Plan the change', prompt: 'Plan', parent: null,
          executionId: null, model: 'example-model', apiKey: { keyId, model: 'example-model' } });
        definition.executionIdentity = await freezeExecutionIdentity(pool, { userId: 'spec-owner', botId: null, deviceId,
          agentDefinition: definition }, pool, denied.task.workspaceId);
        await pool.query('UPDATE agent_runs SET "agentDefinition"=$2 WHERE id=$1', [denied.runId, JSON.stringify(definition)]);
        await executionIdentityForRun(pool, denied.runId, 'spec-owner');
        await pool.query(`UPDATE mikka_organization_resource_policies SET "allowedModelProviders"='[]',revision=revision+1 WHERE "organizationId"=$1`, [organizationId]);
        await assert.rejects(finish(denied.task, denied.runId),
          error => error instanceof GovernanceError && error.detail === 'access_denied');
        assert.equal((await pool.query('SELECT id FROM artifacts WHERE "runId"=$1', [denied.runId])).rowCount, 0);
        assert.equal((await pool.query('SELECT output FROM factory_attempts WHERE id=$1', [denied.task.attemptId])).rows[0].output.specArtifact, undefined);
        const constraint = `spec_write_failure_${randomUUID().replaceAll('-', '')}`;
        await pool.query(`ALTER TABLE artifacts ADD CONSTRAINT "${constraint}" CHECK ("runId" IS DISTINCT FROM '${allowed.runId}'::uuid) NOT VALID`);
        try {
          await assert.rejects(finish(allowed.task, allowed.runId), { code: '23514', constraint });
          assert.equal((await pool.query('SELECT id FROM artifacts WHERE "runId"=$1', [allowed.runId])).rowCount, 0);
        } finally { await pool.query(`ALTER TABLE artifacts DROP CONSTRAINT "${constraint}"`); }
        await finish(allowed.task, allowed.runId);
        const events = await pool.query(`SELECT "runId" FROM coordinator_events WHERE kind='artifact_submitted' AND "runId"=ANY($1::uuid[])`,
          [[denied.runId, allowed.runId]]);
        assert.deepEqual(events.rows, [{ runId: allowed.runId }]);
      }); } finally { await requestScope.close(); }
    });

    await t.test('the same transaction fences account deletion before any Artifact write', async () => {
      const writer = await pool.connect(), deletion = await pool.connect();
      try {
        await writer.query('BEGIN');
        // An existing Artifact performs no INSERT, so only the explicit writer
        // barrier can protect this transaction from account deletion.
        await syncFactorySpecArtifact(writer, task);
        await deletion.query('BEGIN');
        const locked = async () => (await deletion.query<{ acquired: boolean }>(
          `SELECT pg_try_advisory_xact_lock(hashtextextended('mikka-account-write:' || $1::text,0)) AS acquired`, ['spec-owner'])).rows[0].acquired;
        assert.equal(await locked(), false, 'the deletion barrier waits for the actual writer transaction');
        await writer.query('COMMIT');
        assert.equal(await locked(), true, 'the shared barrier releases with the same COMMIT');
        await deletion.query('ROLLBACK');
      } finally {
        await writer.query('ROLLBACK'); await deletion.query('ROLLBACK');
        writer.release(); deletion.release();
      }
      const pending = await fixture();
      await pool.query(`UPDATE factory_attempts SET status='passed',"finishedAt"=now() WHERE id=$1`, [pending.task.attemptId]);
      const guardedTask = { ...pending.task, status: 'passed' as const };
      const before = (await pool.query(`SELECT
        (SELECT count(*)::int FROM artifacts) AS artifacts,
        (SELECT count(*)::int FROM artifact_versions) AS versions,
        (SELECT count(*)::int FROM coordinator_events) AS events`)).rows[0];
      await pool.query('INSERT INTO account_deletion_guards("subjectId","jobId") VALUES ($1,$2)', ['spec-owner', randomUUID()]);
      try {
        await assert.rejects(synchronize(guardedTask), { code: '55000', message: 'account_deletion_pending' });
        assert.deepEqual((await pool.query(`SELECT
          (SELECT count(*)::int FROM artifacts) AS artifacts,
          (SELECT count(*)::int FROM artifact_versions) AS versions,
          (SELECT count(*)::int FROM coordinator_events) AS events`)).rows[0], before);
        assert.equal((await pool.query('SELECT output FROM factory_attempts WHERE id=$1', [pending.task.attemptId])).rows[0].output.specArtifact, undefined);
      } finally { await pool.query('DELETE FROM account_deletion_guards WHERE "subjectId"=$1', ['spec-owner']); }
    });
  } finally {
    await live.close();
    await closeWorkspace();
    await dropTestDatabase(admin, name, pool);
    await admin.end();
  }
});
