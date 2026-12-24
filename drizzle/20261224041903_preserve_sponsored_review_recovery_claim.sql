-- target: MIKKA_DATABASE_URL

CREATE OR REPLACE FUNCTION mikka_fence_coding_review() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  source jsonb;
  target text;
  affected uuid[];
BEGIN
  source := CASE WHEN TG_OP='INSERT' OR TG_TABLE_NAME='factory_attempts' THEN to_jsonb(NEW) ELSE to_jsonb(OLD) END;
  -- Dispatch inserts the run before its Factory attempt is bound. Only the
  -- committed row and ledger classify it; prompt/readOnly are not authority.
  -- An insert deleted again, or older than the final Task executor, changes
  -- no review surface. This check runs at deferred-trigger execution time.
  IF TG_OP='INSERT' AND TG_TABLE_NAME='agent_runs' AND TG_ARGV[0]='task' THEN
    SELECT to_jsonb(r) INTO source FROM agent_runs r
      WHERE r.id=NEW.id AND r."issueId" IS NOT NULL AND r.kind<>'group_chat'
        AND NOT EXISTS (SELECT 1 FROM factory_attempts fa WHERE fa."runId"=r.id AND fa.stage IN ('review','verify','monitor'))
        AND NOT EXISTS (SELECT 1 FROM agent_runs newer WHERE newer."issueId"=r."issueId"
          AND newer.kind<>'group_chat'
          AND NOT EXISTS (SELECT 1 FROM factory_attempts fa WHERE fa."runId"=newer.id AND fa.stage IN ('review','verify','monitor'))
          AND (newer."createdAt",newer.id)>(r."createdAt",r.id));
    IF source IS NULL THEN RETURN NEW; END IF;
  END IF;
  target := source->>TG_ARGV[1];
  -- Actual bind_run owns this lock too. Taking it in the source trigger also
  -- serializes a direct ledger write with a grant before observing its leases.
  IF TG_TABLE_NAME='factory_attempts' THEN
    PERFORM id FROM agent_runs WHERE id=target::uuid FOR UPDATE;
  END IF;
  -- All invalidators keep machine→lease order, including logout from a
  -- different browser racing a begin on the same run with another credential.
  SELECT array_agg(DISTINCT s."runId") INTO affected FROM coding_review_sessions s
    WHERE CASE TG_ARGV[0]
      WHEN 'session' THEN s."credentialKind"='session' AND s."credentialId"=target
      WHEN 'pat' THEN s."credentialKind"='pat' AND s."credentialId"=target
      WHEN 'task' THEN s."taskId"=target::uuid
      WHEN 'run' THEN s."runId"=target::uuid
      WHEN 'device' THEN s."deviceId"=target::uuid
      WHEN 'repo' THEN s."repoId"=target::uuid
      WHEN 'deviceToken' THEN s."deviceTokenId"=target::uuid
      ELSE false END;
  IF affected IS NULL THEN RETURN CASE WHEN TG_OP='DELETE' THEN OLD ELSE NEW END; END IF;
  PERFORM "runId" FROM thread_machines WHERE "runId"=ANY(affected) ORDER BY "runId" FOR UPDATE;
  WITH fenced AS (
    UPDATE coding_review_sessions s
      SET "revokedAt"=COALESCE(s."revokedAt",clock_timestamp()),
        reason=COALESCE(s.reason,TG_ARGV[2]),"retryAt"=clock_timestamp()
      WHERE CASE TG_ARGV[0]
        WHEN 'session' THEN s."credentialKind"='session' AND s."credentialId"=target
        WHEN 'pat' THEN s."credentialKind"='pat' AND s."credentialId"=target
        WHEN 'task' THEN s."taskId"=target::uuid
        WHEN 'run' THEN s."runId"=target::uuid
        WHEN 'device' THEN s."deviceId"=target::uuid
        WHEN 'repo' THEN s."repoId"=target::uuid
        WHEN 'deviceToken' THEN s."deviceTokenId"=target::uuid
        ELSE false END
      RETURNING s.*
  )
  -- Match the direct APP revoke: retire old leases, but do not reset an
  -- unrelated placement's recovery claim. This update cannot re-enter the
  -- machine identity trigger.
  UPDATE thread_machines m SET "lifecycleAt"=clock_timestamp(),lifecycle=m.lifecycle-'reconcileId'-'reconcileUntil'
  WHERE EXISTS (SELECT 1 FROM fenced s WHERE s."runId"=m."runId"
    AND ((s.provider='e2b' AND m."snapshotId" IS DISTINCT FROM 'cloudflare-task-v1')
      OR (s.provider='cloudflare' AND m."snapshotId"='cloudflare-task-v1' AND m.state IN ('running','paused')
        AND m."ownerId"=s."ownerId" AND m."workspaceId"=s."workspaceId" AND m."sandboxId"=s."sandboxId"
        AND m.epoch=s."machineEpoch" AND m."operationId"=s."machineOperationId"
        AND m."issueId"=s."taskId" AND m."deviceId"=s."deviceId" AND m."repoId"=s."repoId")));
  RETURN CASE WHEN TG_OP='DELETE' THEN OLD ELSE NEW END;
END;
$$;
