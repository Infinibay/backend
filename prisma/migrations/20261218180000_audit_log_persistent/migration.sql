-- Persistent, append-only Audit Log with optional SHA-256 hash-chain & trigram search

CREATE EXTENSION IF NOT EXISTS pg_trgm;
CREATE EXTENSION IF NOT EXISTS pgcrypto;

DO $$ BEGIN
  CREATE TYPE "AuditActorType" AS ENUM ('USER', 'SYSTEM', 'AGENT', 'API_KEY');
EXCEPTION
  WHEN duplicate_object THEN null;
END $$;

DO $$ BEGIN
  CREATE TYPE "AuditStatus" AS ENUM ('SUCCESS', 'FAILURE', 'DENIED');
EXCEPTION
  WHEN duplicate_object THEN null;
END $$;

DO $$ BEGIN
  CREATE TYPE "AuditSeverity" AS ENUM ('INFO', 'WARNING', 'ERROR');
EXCEPTION
  WHEN duplicate_object THEN null;
END $$;

CREATE TABLE IF NOT EXISTS "audit_events" (
  "id" TEXT NOT NULL,
  "seq" BIGSERIAL NOT NULL,
  "timestamp" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "actorType" "AuditActorType" NOT NULL,
  "actorId" TEXT,
  "actorEmail" VARCHAR(320),
  "actorName" VARCHAR(200),
  "actorRole" VARCHAR(64),
  "ipAddress" VARCHAR(45),
  "userAgent" VARCHAR(512),
  "requestId" VARCHAR(64),
  "action" VARCHAR(128) NOT NULL,
  "category" VARCHAR(64) NOT NULL,
  "resourceType" VARCHAR(64),
  "resourceId" VARCHAR(128),
  "resourceName" VARCHAR(255),
  "departmentId" TEXT,
  "departmentName" VARCHAR(255),
  "status" "AuditStatus" NOT NULL,
  "severity" "AuditSeverity" NOT NULL DEFAULT 'INFO',
  "summary" VARCHAR(500) NOT NULL,
  "errorMessage" VARCHAR(1000),
  "changes" JSONB,
  "metadata" JSONB,
  "prevHash" CHAR(64),
  "eventHash" CHAR(64),

  CONSTRAINT "audit_events_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "audit_events_seq_key" ON "audit_events"("seq");

CREATE INDEX IF NOT EXISTS "idx_audit_ts_id_desc" ON "audit_events"("timestamp" DESC, "id" DESC);
CREATE INDEX IF NOT EXISTS "idx_audit_actor_ts" ON "audit_events"("actorId", "timestamp" DESC);
CREATE INDEX IF NOT EXISTS "idx_audit_dept_ts" ON "audit_events"("departmentId", "timestamp" DESC);
CREATE INDEX IF NOT EXISTS "idx_audit_resource_ts" ON "audit_events"("resourceType", "resourceId", "timestamp" DESC);
CREATE INDEX IF NOT EXISTS "idx_audit_action_ts" ON "audit_events"("action", "timestamp" DESC);
CREATE INDEX IF NOT EXISTS "idx_audit_category_ts" ON "audit_events"("category", "timestamp" DESC);
CREATE INDEX IF NOT EXISTS "idx_audit_status_ts" ON "audit_events"("status", "timestamp" DESC);
CREATE INDEX IF NOT EXISTS "idx_audit_request_id" ON "audit_events"("requestId");

CREATE INDEX IF NOT EXISTS "idx_audit_search_trgm" ON "audit_events"
  USING gin (
    (coalesce("summary", '') || ' ' || coalesce("resourceName", '') || ' ' || coalesce("actorEmail", '') || ' ' || "action")
    gin_trgm_ops
  );

-- Optional retention overrides on AppSettings
ALTER TABLE "AppSettings" ADD COLUMN IF NOT EXISTS "auditRetentionDays" INTEGER;
ALTER TABLE "AppSettings" ADD COLUMN IF NOT EXISTS "auditArchiveEnabled" BOOLEAN;

-- Immutability trigger: block UPDATE and DELETE unless retention purge is explicitly enabled in-transaction
CREATE OR REPLACE FUNCTION prevent_audit_events_mutation()
RETURNS TRIGGER AS $$
BEGIN
  IF TG_OP = 'DELETE'
     AND current_setting('infinibay.audit_purge_allowed', true) = 'true' THEN
    RETURN OLD;
  END IF;

  RAISE EXCEPTION 'audit_events is append-only (% blocked).', TG_OP
    USING ERRCODE = '42501';
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_audit_events_immutable ON "audit_events";
CREATE TRIGGER trg_audit_events_immutable
  BEFORE UPDATE OR DELETE ON "audit_events"
  FOR EACH ROW
  EXECUTE FUNCTION prevent_audit_events_mutation();

-- SHA-256 hash-chain trigger (can be bypassed per-session with infinibay.audit_hash_chain_disabled = 'true')
CREATE OR REPLACE FUNCTION compute_audit_event_hash()
RETURNS TRIGGER AS $$
DECLARE
  v_prev TEXT;
  v_canonical TEXT;
BEGIN
  IF current_setting('infinibay.audit_hash_chain_disabled', true) = 'true' THEN
    RETURN NEW;
  END IF;

  PERFORM pg_advisory_xact_lock(7391826450192837);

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

DROP TRIGGER IF EXISTS trg_audit_events_hash_chain ON "audit_events";
CREATE TRIGGER trg_audit_events_hash_chain
  BEFORE INSERT ON "audit_events"
  FOR EACH ROW
  EXECUTE FUNCTION compute_audit_event_hash();
