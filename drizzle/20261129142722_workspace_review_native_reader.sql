-- target: MIKKA_DATABASE_URL
-- migrate: reviewed-data #3561 Allow NULL snapshots only for strict native-v2 batches with source evidence; preserve legacy snapshot/comment foreign keys and retained rows without backfill or deletion.

-- Reader-first expansion of the existing immutable delivery batch. Legacy
-- snapshots/comments/FKs and all retained rows are unchanged; no native writer
-- is enabled by this migration. JSON missing/NULL fields must fail the CHECK.
-- Non-NULL snapshots retain the original SQL shape and size constraints;
-- application v1 parsing remains strict, including incomplete historical data.
ALTER TABLE coding_workspace_review_batches ALTER COLUMN "snapshotId" DROP NOT NULL;
ALTER TABLE coding_workspace_review_batches ADD CONSTRAINT coding_workspace_review_batch_source_kind CHECK (
  COALESCE("snapshotId" IS NOT NULL OR (
    "snapshotId" IS NULL AND jsonb_typeof(input)='object' AND input->'version'='2'::jsonb
    AND input ?& ARRAY['version','sourceVersion','runId','repoId','source','commentIds']
    AND jsonb_typeof(input->'sourceVersion')='string' AND input->>'sourceVersion' ~ '^[a-f0-9]{64}$'
    AND jsonb_typeof(input->'runId')='string' AND jsonb_typeof(input->'repoId')='string'
    AND jsonb_typeof(input->'commentIds')='array'
    AND (input ? 'agent') <> (input ? 'native')
    AND ((destination='agent' AND jsonb_typeof(input->'agent')='object'
      AND (input->'agent') ?& ARRAY['text','comments','note','failedCheckRefs']
      AND jsonb_typeof(input->'agent'->'text')='string' AND jsonb_typeof(input->'agent'->'comments')='array'
      AND jsonb_typeof(input->'agent'->'note')='string' AND jsonb_typeof(input->'agent'->'failedCheckRefs')='array')
      OR (destination='github' AND jsonb_typeof(input->'native')='object'
      AND (input->'native') ?& ARRAY['githubAccountId','write']
      AND jsonb_typeof(input->'native'->'githubAccountId')='string'
      AND jsonb_typeof(input->'native'->'write')='object'
      AND (input->'native'->'write') ?& ARRAY['kind','event','note','comments']
      AND input->'native'->'write'->>'kind'='github_review'
      AND jsonb_typeof(input->'native'->'write'->'event')='string'
      AND jsonb_typeof(input->'native'->'write'->'note')='string'
      AND jsonb_typeof(input->'native'->'write'->'comments')='array'))
    AND jsonb_typeof(input->'source')='object'
    AND (input->'source') ?& ARRAY['kind','reference','diffBaseSha','manifestComplete']
    AND input->'source'->>'kind'='github_pull_request' AND input->'source'->'manifestComplete'='true'::jsonb
    AND jsonb_typeof(input->'source'->'diffBaseSha')='string'
    AND jsonb_typeof(input->'source'->'reference')='object'
    AND (input->'source'->'reference') ?& ARRAY['runId','repoId','repositoryId','number','baseSha','headSha']
    AND input->'source'->'reference'->'runId'=input->'runId'
    AND input->'source'->'reference'->'repoId'=input->'repoId'
    AND jsonb_typeof(input->'source'->'reference'->'repositoryId')='string'
    AND jsonb_typeof(input->'source'->'reference'->'number')='number'
    AND jsonb_typeof(input->'source'->'reference'->'baseSha')='string'
    AND jsonb_typeof(input->'source'->'reference'->'headSha')='string'
    AND jsonb_typeof("sourceEvidence")='object' AND "sourceEvidence"->'version'='2'::jsonb
    AND "sourceEvidence" ?& ARRAY['version','scopeDigest','sourceDigest','workspaceId','taskId','runId','repoId','destination','fingerprint','sourceVersion','anchors']
    AND jsonb_typeof("sourceEvidence"->'scopeDigest')='string'
    AND jsonb_typeof("sourceEvidence"->'sourceDigest')='string'
    AND jsonb_typeof("sourceEvidence"->'workspaceId')='string'
    AND jsonb_typeof("sourceEvidence"->'taskId')='string'
    AND "sourceEvidence"->'runId'=input->'runId' AND "sourceEvidence"->'repoId'=input->'repoId'
    AND "sourceEvidence"->>'destination'=destination AND "sourceEvidence"->>'fingerprint'=fingerprint
    AND "sourceEvidence"->'sourceVersion'=input->'sourceVersion'
    AND jsonb_typeof("sourceEvidence"->'anchors')='array'
  ), false)
);
