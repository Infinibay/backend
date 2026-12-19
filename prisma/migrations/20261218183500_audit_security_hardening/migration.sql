-- Audit security hardening (C3, M2, H9)

-- C3: Assign audit_events.seq unconditionally inside compute_audit_event_hash()
-- (strictly after acquiring the advisory lock when hash-chaining is enabled) so
-- callers cannot spoof or collide sequence numbers.
CREATE OR REPLACE FUNCTION compute_audit_event_hash()
RETURNS TRIGGER AS $$
DECLARE
  v_prev TEXT;
  v_canonical TEXT;
BEGIN
  IF current_setting('infinibay.audit_hash_chain_disabled', true) = 'true' THEN
    NEW."seq" := nextval(pg_get_serial_sequence('"audit_events"', 'seq'));
    RETURN NEW;
  END IF;

  PERFORM pg_advisory_xact_lock(7391826450192837);

  NEW."seq" := nextval(pg_get_serial_sequence('"audit_events"', 'seq'));

  SELECT "eventHash" INTO v_prev
  FROM "audit_events"
  ORDER BY "seq" DESC
  LIMIT 1;

  NEW."timestamp" := COALESCE(NEW."timestamp", now())::timestamptz(3);

  v_canonical := NEW."seq"::text || '|' ||
    to_char(NEW."timestamp" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') || '|' ||
    NEW."actorType"::text || '|' ||
    coalesce(NEW."actorId", '') || '|' ||
    coalesce(NEW."actorEmail", '') || '|' ||
    NEW."action" || '|' ||
    coalesce(NEW."resourceType", '') || '|' ||
    coalesce(NEW."resourceId", '') || '|' ||
    coalesce(NEW."departmentId", '') || '|' ||
    NEW."status"::text || '|' ||
    coalesce(NEW."summary", '') || '|' ||
    coalesce(NEW."changes"::text, '') || '|' ||
    coalesce(NEW."metadata"::text, '') || '|' ||
    coalesce(v_prev, 'GENESIS');

  NEW."prevHash" := v_prev;
  NEW."eventHash" := encode(digest(v_canonical, 'sha256'), 'hex');

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- M2: Block TRUNCATE on audit_events unless infinibay.audit_purge_allowed = 'true'
CREATE OR REPLACE FUNCTION prevent_audit_events_mutation()
RETURNS TRIGGER AS $$
BEGIN
  IF TG_OP = 'DELETE'
     AND current_setting('infinibay.audit_purge_allowed', true) = 'true' THEN
    RETURN OLD;
  END IF;
  IF TG_OP = 'TRUNCATE'
     AND current_setting('infinibay.audit_purge_allowed', true) = 'true' THEN
    RETURN NULL;
  END IF;

  RAISE EXCEPTION 'audit_events is append-only (% blocked).', TG_OP
    USING ERRCODE = '42501';
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_audit_events_no_truncate ON "audit_events";
CREATE TRIGGER trg_audit_events_no_truncate
  BEFORE TRUNCATE ON "audit_events"
  FOR EACH STATEMENT
  EXECUTE FUNCTION prevent_audit_events_mutation();

-- H9: One-time idempotent backfill granting audit:export to existing ADMIN roles
-- that already hold audit:view, preserving audit:view's exact scope.
INSERT INTO "RolePermission" ("id", "roleId", "permission", "scope", "createdAt", "updatedAt")
SELECT gen_random_uuid()::text, rp."roleId", 'audit:export', rp."scope", CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
FROM "Role" r
INNER JOIN "RolePermission" rp ON rp."roleId" = r."id"
WHERE r."key" = 'ADMIN'
  AND rp."permission" = 'audit:view'
ON CONFLICT ("roleId", "permission") DO NOTHING;
