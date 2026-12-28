import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { factory194Fixture } from "../../tests/helpers/factory194";
import { factory194Target } from "../../tests/helpers/factory194-target";
import { FactoryError } from "./approval-contract";
import type { FactoryCaptureEvidence } from "./evidence";
import { handleFactoryApproval } from "./approval-http";
import { disposableDatabase } from '../../tests/helpers/e2e-target.mjs'

const ci = process.env.CI === "true" && process.env.GITHUB_ACTIONS === "true";
const db =
  process.env.FACTORY194_TEST_URL ??
  (disposableDatabase() ? process.env.E2E_DATABASE_URL : undefined);
if (process.env.REQUIRE_DB === "1" && !db)
  throw new Error(
    "Factory approval DB test requires an explicit disposable database",
  );
if (db) {
  factory194Target(db, ci);
}
const rejects = (fn: () => Promise<unknown>, code: string) =>
  assert.rejects(fn, (e) => e instanceof FactoryError && e.code === code);
test(
  "isolated PG17: human acceptance atomically binds and activates one exact skill",
  { skip: !db, timeout: 120000 },
  async (t) => {
    const f = await factory194Fixture(db!);
    try {
      const { actor, pool } = f;
      await t.test('direct approval refuses missing visual evidence with HTTP 409 after committing blocked',async()=>{
        const x=await f.prepare(actor,{visual:false}),service=f.service();
        const response=await handleFactoryApproval(service,{actor,authorization:null,method:'POST',taskId:x.task.id,origin:'https://mikka.example',
          url:`https://mikka.example/api/factory/tasks/${x.task.id}/approval`,body:{operation:'approve',input:x.approval}});
        assert.equal(response.status,409);
        assert.deepEqual(response.body,{error:'factory_visual_evidence_required'});
        assert.equal((await pool.query('SELECT status FROM factory_tasks WHERE id=$1',[x.task.id])).rows[0].status,'blocked');
        assert.equal((await pool.query('SELECT id FROM factory_approvals WHERE "taskId"=$1',[x.task.id])).rowCount,0);
      });
      await t.test('direct approval cannot hand over a PR whose public evidence was revoked',async()=>{
        const x=await f.prepare(actor),service=f.service();
        await pool.query(`UPDATE run_capture_shares SET "revokedAt"=now() WHERE "captureId" IN (
          SELECT c.id FROM run_captures c JOIN factory_candidates candidate ON candidate."runId"=c."runId" WHERE candidate.id=$1)`,[x.task.candidateId]);
        await rejects(()=>service.approve(actor,x.approval),'factory_public_evidence_required');
        assert.equal((await pool.query('SELECT status FROM factory_tasks WHERE id=$1',[x.task.id])).rows[0].status,'blocked');
        assert.equal((await pool.query('SELECT id FROM factory_approvals WHERE "taskId"=$1',[x.task.id])).rowCount,0);
      });
      await t.test("run captures are display-only evidence behind the existing owner, issue and source fences", async () => {
        const x = await f.prepare(actor, { capture: true }), service = f.service();
        const captureId = x.captureId!;
        const read = await service.evidence(actor, x.task.id);
        const entry = read.manifest.artifacts.find(a => "captureId" in a && a.captureId === captureId) as (FactoryCaptureEvidence & { artifact: string; kind: string; stage: string }) | undefined;
        assert.ok(entry && "captureId" in entry);
        assert.equal(entry.artifact, `run-capture:${captureId}`);
        assert.equal(entry.kind, "screenshot");
        assert.equal(entry.stage, "verify");
        assert.equal(entry.contentType, "image/png");
        assert.equal(entry.title, "Home");
        assert.equal(entry.size, 3);
        assert.equal(entry.durationMs, null);
        assert.deepEqual(await service.capture(actor, x.task.id, captureId), { ownerId: actor.userId, captureId });
        const rejectsCapture = (id = captureId) => rejects(() => service.capture(actor, x.task.id, id), "factoryArtifactMissing");
        await rejectsCapture(randomUUID());
        await rejects(() => service.capture({ userId: "someone-else", sessionId: actor.sessionId }, x.task.id, captureId), "factoryNotFound");
        f.permission.allowed = false;
        try { await rejects(() => service.capture(actor, x.task.id, captureId), "factoryNotFound"); }
        finally { f.permission.allowed = true; }
        f.source.allowed = false;
        try { await rejects(() => service.capture(actor, x.task.id, captureId), "factoryNotFound"); }
        finally { f.source.allowed = true; }
        const captures = await pool.query('SELECT "runId" FROM run_captures WHERE id=$1', [captureId]);
        await pool.query('UPDATE run_captures SET "userId"=$2 WHERE id=$1', [captureId, "someone-else"]);
        await rejectsCapture();
        await pool.query(`UPDATE run_captures SET "userId"=$2,kind='video' WHERE id=$1`, [captureId, actor.userId]);
        await rejects(() => service.capture(actor, x.task.id, captureId), "factoryEvidenceMismatch");
        await pool.query(`UPDATE run_captures SET kind='image',status='failed' WHERE id=$1`, [captureId]);
        await rejectsCapture();
        await pool.query(`UPDATE run_captures SET status='ready',"runId"=$2 WHERE id=$1`, [captureId, randomUUID()]);
        await rejectsCapture();
        await pool.query('UPDATE run_captures SET "runId"=$2,sha256=$3 WHERE id=$1', [captureId, captures.rows[0].runId, "f".repeat(64)]);
        const changed = await service.evidence(actor, x.task.id);
        assert.equal(changed.evidenceDigest, read.evidenceDigest);
        assert.equal((await pool.query('SELECT count(*)::int AS n FROM factory_evidence_reads')).rows[0].n, 0);
        const approved = await service.approve(actor, x.approval);
        assert.ok(approved.approvalId);
        assert.equal((await pool.query('SELECT "evidenceDigest" FROM factory_approvals WHERE id=$1', [approved.approvalId])).rows[0].evidenceDigest, null);
        const sentBack = await f.prepare(actor, { capture: true });
        const rejected = await service.reject(actor, { binding: sentBack.approval.binding, eventId: randomUUID(), candidateId: sentBack.approval.binding.candidateId!, failedEvidence: [`run-capture:${sentBack.captureId}`] });
        assert.ok(rejected.rejectionId);
        assert.equal((await service.ledger(actor, sentBack.task.id)).rejections[0].failedEvidenceCount, 1);
      });
      async function states(taskId:string) {
        return (await pool.query(`SELECT t.stage,t.status,
          (SELECT count(*)::int FROM factory_approvals a WHERE a."taskId"=t.id) approvals,
          (SELECT count(*)::int FROM factory_publications p WHERE p."taskId"=t.id) publications,
          (SELECT count(*)::int FROM fixture_skill_effect e WHERE e.version=t."candidateId") effects
          FROM factory_tasks t WHERE t.id=$1`, [taskId])).rows[0];
      }
      const http=(taskId:string,input:unknown,operation='approve',override={})=>handleFactoryApproval(f.service(),{actor,
        authorization:null,method:'POST',taskId,origin:'https://mikka.example',url:`https://mikka.example/api/factory/tasks/${taskId}/approval`,
        body:{operation,input},...override});
      await t.test('ten concurrent human approvals produce one returned receipt and one committed activation',async()=>{
        const x=await f.prepare();
        const responses=await Promise.all(Array.from({length:10},()=>http(x.task.id,x.approval)));
        for(const r of responses){assert.equal(r.status,200,JSON.stringify(r.body));assert.deepEqual(r.body,responses[0]!.body);}
        const result=await f.service().approve(actor,x.approval);
        assert.deepEqual(await states(x.task.id),{stage:'publish',status:'passed',approvals:1,publications:1,effects:1});
        const row=(await pool.query('SELECT * FROM factory_publications WHERE id=$1',[result.publicationId])).rows[0];
        assert.equal(row.status,'succeeded');assert.equal(row.receipt.verifiedTarget.kind,'skill-activation');
        assert.equal((await http(x.task.id,{...row.request,eventId:randomUUID()},'publish')).status,200);
        assert.equal((await http(x.task.id,{...row.request,publicationId:row.id},'reconcile')).status,200);
        await rejects(()=>f.service().approve(actor,{...x.approval,targetEnvironment:'production'}),'factoryReplayMismatch');
        assert.equal((await http(x.task.id,{...row.request,targetEnvironment:'production'},'publish')).status,409);
        assert.equal((await http(x.task.id,{...row.request,publicationId:randomUUID()},'reconcile')).status,409);
      });
      await t.test('historical reserved/uncertain skill IDs resume explicitly; a read never creates a missing effect and a revoked grant never acts',async()=>{
        // Reconstitute the old committed cut after approval+reserve, before
        // publication was completed. This is test state, not a data migration.
        async function oldReservation(status:'reserved'|'uncertain',effectExists=false){
          const x=await f.prepare(),result=await f.service().approve(actor,x.approval);
          const p=(await pool.query('SELECT id,request FROM factory_publications WHERE id=$1',[result.publicationId])).rows[0];
          const binding=p.request.binding;
          await pool.query('DELETE FROM factory_events WHERE "taskId"=$1 AND "eventId"=$2',[x.task.id,p.request.eventId]);
          await pool.query('UPDATE factory_tasks SET status=$2,revision=$3 WHERE id=$1',[x.task.id,'pending',binding.revision]);
          await pool.query('UPDATE factory_attempts SET status=$2,output=$3,"finishedAt"=NULL WHERE id=$1',[binding.attemptId,'pending','{}']);
          await pool.query('UPDATE factory_publications SET status=$2,receipt=NULL,result=NULL,"finishedAt"=NULL WHERE id=$1',[p.id,status]);
          if(!effectExists)await pool.query('DELETE FROM fixture_skill_effect WHERE id=$1',[p.id]);
          return{x,p,result};
        }
        for(const status of ['reserved','uncertain'] as const){
          const {x,p}=await oldReservation(status);
          const reconcile={...p.request,publicationId:p.id};
          await rejects(()=>f.service().reconcile(actor,reconcile),'factorySkillActivationEvidenceRequired');
          assert.deepEqual(await states(x.task.id),{stage:'publish',status:'pending',approvals:1,publications:1,effects:0});
          await rejects(()=>f.service().publish({userId:'not-the-owner'},p.request),'factoryNotFound');
          const completed=await f.service().publish(actor,p.request);
          assert.equal(completed.publicationId,p.id);assert.equal((await f.service().reconcile(actor,reconcile)).publicationId,p.id);
          assert.deepEqual(await states(x.task.id),{stage:'publish',status:'passed',approvals:1,publications:1,effects:1});
        }
        const observed=await oldReservation('uncertain',true);
        assert.equal((await f.service().reconcile(actor,{...observed.p.request,publicationId:observed.p.id})).publicationId,observed.p.id);
        const revoked=await oldReservation('reserved');
        await pool.query('UPDATE factory_approvals SET "revokedAt"=now() WHERE id=$1',[revoked.result.approvalId]);
        await rejects(()=>f.service().publish(actor,revoked.p.request),'factoryApprovalInvalid');
        assert.deepEqual(await states(revoked.x.task.id),{stage:'publish',status:'pending',approvals:1,publications:1,effects:0});
      });
      await t.test('injected failure after the local registry write rolls back task, permission, receipt AND effect',async()=>{
        const x=await f.prepare(),broken=f.service(async(tx,input,readOnly)=>{
          await f.registry(tx,input,readOnly);throw new Error('synthetic post-activation crash');
        });
        await assert.rejects(broken.approve(actor,x.approval),/synthetic post-activation crash/);
        assert.deepEqual(await states(x.task.id),{stage:'approval',status:'pending',approvals:0,publications:0,effects:0});
        await f.service().approve(actor,x.approval);
        assert.deepEqual(await states(x.task.id),{stage:'publish',status:'passed',approvals:1,publications:1,effects:1});
      });
      await t.test('reject external deployment, tampered evidence, foreign owner, changed session, origin and delegated access without a row',async()=>{
        const x=await f.prepare(), svc=f.service();
        await rejects(()=>svc.approve(actor,{...x.approval,action:'deploy_preview'}),'factoryAcceptanceIsMerge');
        await rejects(()=>svc.approve(actor,{...x.approval,target:'external:deploy'}),'factoryPublicationUnavailable');
        await rejects(()=>svc.approve(actor,{...x.approval,candidate:{...x.candidate,sha:'c'.repeat(40)}}),'factoryEvidenceMismatch');
        assert.equal((await http(x.task.id,x.approval,'approve',{origin:'https://elsewhere.invalid'})).status,403);
        assert.equal((await http(x.task.id,x.approval,'approve',{authorization:'Bearer synthetic-delegated'})).status,401);
        await rejects(()=>svc.approve({userId:'unrelated'},x.approval),'factoryNotFound');
        await rejects(()=>svc.approve({userId:actor.userId,sessionId:randomUUID()},x.approval),'factoryHumanRequired');
        await rejects(()=>svc.approve({userId:actor.userId},x.approval),'factoryHumanRequired');
        assert.deepEqual(await states(x.task.id),{stage:'approval',status:'pending',approvals:0,publications:0,effects:0});
      });
    } finally { await f.close(); }
  },
);
