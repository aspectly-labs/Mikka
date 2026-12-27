-- migrate: reviewed-data #3775 Add storage accounting and adjust the attachment constraint and custody trigger. Existing rows are retained; runtime expiry clears originals and preserves extracted text.
-- target: MIKKA_DATABASE_URL
SET LOCAL lock_timeout = '5s';

CREATE TABLE workspace_storage_overrides (
  "workspaceId" uuid PRIMARY KEY,
  "storageLimitBytes" bigint CHECK ("storageLimitBytes" BETWEEN 1 AND 9007199254740991),
  "dailyUploadLimitBytes" bigint CHECK ("dailyUploadLimitBytes" BETWEEN 1 AND 9007199254740991),
  "largeAttachmentRetentionDays" integer CHECK ("largeAttachmentRetentionDays" BETWEEN 1 AND 36500)
);

-- Kept independently of original files so deletion cannot reset the rolling allowance.
CREATE TABLE workspace_storage_uploads (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  "workspaceId" uuid NOT NULL,
  "sizeBytes" integer NOT NULL CHECK ("sizeBytes" >= 0),
  "createdAt" timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX workspace_storage_uploads_window_idx ON workspace_storage_uploads ("workspaceId","createdAt");
CREATE INDEX workspace_storage_uploads_prune_idx ON workspace_storage_uploads ("createdAt",id);

ALTER TABLE chat_attachments
  ADD COLUMN "storageWorkspaceId" uuid,
  ADD COLUMN "storageExpiresAt" timestamptz,
  ADD COLUMN "expiredAt" timestamptz,
  DROP CONSTRAINT chat_attachment_storage,
  ADD CONSTRAINT chat_attachment_storage CHECK (
    state <> 'ready' OR
    ("expiredAt" IS NOT NULL AND num_nonnulls("storageKey","inlineData") = 0) OR
    ("expiredAt" IS NULL AND num_nonnulls("storageKey","inlineData") = 1 AND
      (sha256 IS NOT NULL OR ("storageKey" IS NOT NULL AND "storageKey" ~ '/etag-[a-f0-9]{32}$')))
  ) NOT VALID;
CREATE INDEX chat_attachment_storage_usage_idx ON chat_attachments
  (coalesce("storageWorkspaceId","workspaceId"),size DESC,id) WHERE "removedAt" IS NULL AND "expiredAt" IS NULL;
CREATE INDEX chat_attachment_storage_due_idx ON chat_attachments ("storageExpiresAt")
  WHERE "expiredAt" IS NULL AND "removedAt" IS NULL AND "storageExpiresAt" IS NOT NULL;
CREATE INDEX chat_attachment_storage_backfill_idx ON chat_attachments
  (coalesce("storageWorkspaceId","workspaceId"),"usedAt",id)
  WHERE state='ready' AND "usedAt" IS NOT NULL AND "expiredAt" IS NULL AND "removedAt" IS NULL
    AND "storageExpiresAt" IS NULL AND size > 5242880;

-- The approved content transition preserves the row, custody, size and extracted text.
CREATE OR REPLACE FUNCTION mikka_chat_attachment_custody_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF ROW(NEW."workspaceId",NEW."resourceKind",NEW."resourceId",NEW."scopeOwnerId",NEW."userId",NEW."botId",NEW."runId",NEW."conversationId")
    IS DISTINCT FROM ROW(OLD."workspaceId",OLD."resourceKind",OLD."resourceId",OLD."scopeOwnerId",OLD."userId",OLD."botId",OLD."runId",OLD."conversationId")
    OR (OLD."storageWorkspaceId" IS NOT NULL AND NEW."storageWorkspaceId" IS DISTINCT FROM OLD."storageWorkspaceId")
    OR (NEW."storageWorkspaceId" IS NOT NULL AND NEW."workspaceId" IS NOT NULL AND NEW."storageWorkspaceId" <> NEW."workspaceId") THEN
    RAISE EXCEPTION 'chatAttachmentCustodyImmutable' USING ERRCODE='55000';
  END IF;
  IF OLD."usedAt" IS NOT NULL AND NEW."usedAt" IS DISTINCT FROM OLD."usedAt" THEN
    RAISE EXCEPTION 'chatAttachmentUseImmutable' USING ERRCODE='55000';
  END IF;
  IF OLD.state='ready' AND (
    ROW(NEW.state,NEW.name,NEW."mediaType",NEW.size,NEW.sha256,NEW."textContent")
      IS DISTINCT FROM ROW(OLD.state,OLD.name,OLD."mediaType",OLD.size,OLD.sha256,OLD."textContent") OR
    (ROW(NEW."storageKey",NEW."inlineData",NEW."expiredAt")
      IS DISTINCT FROM ROW(OLD."storageKey",OLD."inlineData",OLD."expiredAt")
      AND NOT (OLD."expiredAt" IS NULL AND NEW."expiredAt" IS NOT NULL AND
        NEW."storageKey" IS NULL AND NEW."inlineData" IS NULL AND
        (NEW."removedAt" IS NOT NULL OR (coalesce(OLD."storageExpiresAt" <= now(),false) AND OLD."usedAt" IS NOT NULL))))
  ) THEN
    RAISE EXCEPTION 'chatAttachmentContentImmutable' USING ERRCODE='55000';
  END IF;
  RETURN NEW;
END;
$$;

CREATE FUNCTION mikka_storage_attribute_attachment(attachment uuid, tenant uuid) RETURNS void LANGUAGE sql AS $$
  UPDATE chat_attachments SET "storageWorkspaceId"=tenant WHERE id=attachment AND "storageWorkspaceId" IS NULL;
$$;

-- A digest is physically deduplicated inside its owning Drive namespace.
-- Archives retain their head; historical manifests make no contribution.
CREATE FUNCTION mikka_workspace_drive_bytes(tenant uuid, replace_volume text DEFAULT NULL,
  replacement_owner text DEFAULT NULL, replacement jsonb DEFAULT '[]'::jsonb) RETURNS bigint LANGUAGE sql STABLE AS $$
  SELECT coalesce(sum(size_bytes),0)::bigint FROM (
    SELECT owner_id,sha256,max(size_bytes) AS size_bytes FROM (
      SELECT e."ownerId" AS owner_id,e.sha256,e."sizeBytes" AS size_bytes
        FROM drive_volume_entries e JOIN drive_volumes v ON v.id=e."volumeId"
        WHERE v."workspaceId"=tenant AND v.id IS DISTINCT FROM replace_volume
      UNION ALL
      SELECT replacement_owner,entry.sha256,entry."sizeBytes"
        FROM jsonb_to_recordset(replacement) AS entry(sha256 text,"sizeBytes" integer)
    ) all_entries GROUP BY owner_id,sha256
  ) unique_blobs;
$$;

CREATE FUNCTION mikka_workspace_storage_usage(tenant uuid)
RETURNS TABLE(chat_bytes bigint,drive_bytes bigint,uploaded_bytes bigint) LANGUAGE sql STABLE AS $$
  SELECT
    (SELECT coalesce(sum(size),0) FROM chat_attachments
      WHERE coalesce("storageWorkspaceId","workspaceId")=tenant AND "removedAt" IS NULL AND "expiredAt" IS NULL),
    mikka_workspace_drive_bytes(tenant),
    (SELECT coalesce(sum("sizeBytes"),0) FROM workspace_storage_uploads
      WHERE "workspaceId"=tenant AND "createdAt">now()-interval '24 hours') +
    (SELECT coalesce(sum(size),0) FROM chat_attachments
      WHERE "workspaceId"=tenant AND "storageWorkspaceId" IS NULL AND "createdAt">now()-interval '24 hours');
$$;

CREATE FUNCTION mikka_storage_schedule_attachments(tenant uuid, attachments uuid[], retention_days integer)
RETURNS void LANGUAGE sql AS $$
  UPDATE chat_attachments SET "storageExpiresAt"="usedAt" + make_interval(days => retention_days)
  WHERE id=ANY(attachments) AND coalesce("storageWorkspaceId","workspaceId")=tenant
    AND "usedAt" IS NOT NULL AND "storageExpiresAt" IS NULL AND "expiredAt" IS NULL
    AND "removedAt" IS NULL AND size>5242880;
$$;

CREATE FUNCTION mikka_storage_reschedule_attachments(tenant uuid, retention_days integer)
RETURNS void LANGUAGE sql AS $$
  UPDATE chat_attachments a SET "storageExpiresAt"="usedAt" + make_interval(days => retention_days)
  WHERE coalesce("storageWorkspaceId","workspaceId")=tenant AND "usedAt" IS NOT NULL AND size>5242880
    AND "expiredAt" IS NULL AND "removedAt" IS NULL
    AND NOT EXISTS (SELECT 1 FROM account_deletion_guards g WHERE g."subjectId"=a."userId");
$$;

CREATE FUNCTION mikka_storage_attachment_backfill(batch integer)
RETURNS TABLE(id uuid,tenant uuid) LANGUAGE sql STABLE AS $$
  SELECT a.id,coalesce(a."storageWorkspaceId",a."workspaceId")
  FROM chat_attachments a WHERE state='ready' AND "usedAt" IS NOT NULL
    AND "storageExpiresAt" IS NULL AND "expiredAt" IS NULL AND "removedAt" IS NULL AND size>5242880
    AND coalesce(a."storageWorkspaceId",a."workspaceId") IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM account_deletion_guards g WHERE g."subjectId"=a."userId")
  ORDER BY "usedAt",a.id LIMIT batch;
$$;

CREATE FUNCTION mikka_storage_next_due() RETURNS timestamptz LANGUAGE sql STABLE AS $$
  SELECT least(
    (SELECT min("storageExpiresAt") FROM chat_attachments a
      WHERE "expiredAt" IS NULL AND "removedAt" IS NULL AND "storageExpiresAt" IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM account_deletion_guards g WHERE g."subjectId"=a."userId")),
    (SELECT now() FROM mikka_storage_attachment_backfill(1)),
    (SELECT min("createdAt")+interval '24 hours' FROM workspace_storage_uploads)
  );
$$;

CREATE FUNCTION mikka_storage_expire_attachments(batch integer)
RETURNS SETOF uuid LANGUAGE sql AS $$
  WITH selected AS MATERIALIZED (
    SELECT id,"storageKey","userId",coalesce("storageWorkspaceId","workspaceId") AS tenant
    FROM chat_attachments a WHERE "storageExpiresAt" <= now() AND "expiredAt" IS NULL AND "removedAt" IS NULL
      AND NOT EXISTS (SELECT 1 FROM account_deletion_guards g WHERE g."subjectId"=a."userId")
    ORDER BY "storageExpiresAt",id LIMIT batch FOR UPDATE SKIP LOCKED
  ), retire AS (
    INSERT INTO chat_attachment_retirements("storageKey","userId")
    SELECT "storageKey","userId" FROM selected WHERE "storageKey" IS NOT NULL ON CONFLICT DO NOTHING
  )
  UPDATE chat_attachments a SET "storageKey"=NULL,"inlineData"=NULL,"expiredAt"=now()
    FROM selected WHERE a.id=selected.id RETURNING selected.tenant;
$$;

CREATE FUNCTION mikka_storage_remove_attachments(tenant uuid, actor text, administrator boolean, attachments uuid[])
RETURNS uuid[] LANGUAGE plpgsql AS $$
DECLARE removed uuid[];
BEGIN
  PERFORM id FROM chat_attachments WHERE id=ANY(attachments)
    AND coalesce("storageWorkspaceId","workspaceId")=tenant AND ("userId"=actor OR administrator)
    ORDER BY id FOR UPDATE;
  IF (SELECT count(*) FROM chat_attachments WHERE id=ANY(attachments)
      AND coalesce("storageWorkspaceId","workspaceId")=tenant AND ("userId"=actor OR administrator)
      AND NOT EXISTS (SELECT 1 FROM account_deletion_guards g WHERE g."subjectId"=chat_attachments."userId")) <> cardinality(attachments) THEN
    RETURN NULL;
  END IF;
  WITH selected AS MATERIALIZED (
    SELECT id,"userId","storageKey","uploadKey","uploadExpiresAt" FROM chat_attachments
    WHERE id=ANY(attachments) AND "removedAt" IS NULL
  ), retire AS (
    INSERT INTO chat_attachment_retirements("storageKey","userId","notBefore")
    SELECT "storageKey","userId",now() FROM selected WHERE "storageKey" IS NOT NULL
    UNION ALL SELECT "uploadKey","userId",coalesce("uploadExpiresAt",now()) FROM selected WHERE "uploadKey" IS NOT NULL
    ON CONFLICT DO NOTHING
  ), changed AS (
    UPDATE chat_attachments a SET "removedAt"=now(),"expiredAt"=coalesce(a."expiredAt",now()),
      "storageKey"=NULL,"inlineData"=NULL,"uploadKey"=NULL,"uploadExpiresAt"=NULL
    FROM selected WHERE a.id=selected.id RETURNING a.id
  )
  SELECT coalesce(array_agg(id),'{}'::uuid[]) INTO removed FROM changed;
  RETURN removed;
END;
$$;

-- Historical thread reads can still resolve metadata for manually removed sent files.
CREATE FUNCTION mikka_storage_removed_sent_attachment(attachment uuid)
RETURNS SETOF chat_attachments LANGUAGE sql STABLE AS $$
  SELECT * FROM chat_attachments WHERE id=attachment AND state='ready'
    AND "removedAt" IS NOT NULL AND "usedAt" IS NOT NULL AND "expiredAt" IS NOT NULL;
$$;

CREATE FUNCTION mikka_storage_items(tenant uuid, actor text, administrator boolean,
  project_ids uuid[], after_size integer, after_id text, page_size integer)
RETURNS TABLE(id text,name text,size integer,media_type text,source_kind text,thread_id uuid,
  thread_title text,created_at timestamptz,deletable boolean) LANGUAGE sql STABLE AS $$
  SELECT * FROM (
    SELECT a.id::text,a.name,a.size,a."mediaType",'attachment'::text,
      CASE WHEN a."userId"=actor THEN a."runId" END,r.title,a."createdAt",true
    FROM chat_attachments a LEFT JOIN agent_runs r ON r.id=a."runId" AND a."userId"=actor
    WHERE coalesce(a."storageWorkspaceId",a."workspaceId")=tenant
      AND (a."userId"=actor OR administrator) AND a.state='ready' AND a."removedAt" IS NULL AND a."expiredAt" IS NULL
    UNION ALL
    SELECT v.id||':'||e.path,e.path,e."sizeBytes",'application/octet-stream','drive',NULL,NULL,coalesce(b."createdAt",v."createdAt"),false
    FROM drive_volume_entries e JOIN drive_volumes v ON v.id=e."volumeId"
    LEFT JOIN drive_blobs b ON b."ownerId"=e."ownerId" AND b.sha256=e.sha256
    WHERE v."workspaceId"=tenant AND (v."ownerId"=actor OR v."driveScope"='team-workspace'
      OR (v."driveScope"='project' AND v."scopeId"=ANY(project_ids::text[])))
  ) AS items(id,name,size,media_type,source_kind,thread_id,thread_title,created_at,deletable)
  WHERE after_size IS NULL OR size < after_size OR (size=after_size AND id COLLATE "C" > after_id COLLATE "C")
  ORDER BY size DESC,id COLLATE "C" LIMIT page_size;
$$;
