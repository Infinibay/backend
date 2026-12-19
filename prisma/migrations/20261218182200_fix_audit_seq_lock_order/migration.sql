-- Ensure audit_events.seq is assigned strictly AFTER acquiring the transaction
-- advisory lock inside compute_audit_event_hash(), so concurrent INSERTs cannot
-- receive out-of-order seq values relative to the hash-chain.
ALTER TABLE "audit_events" ALTER COLUMN "seq" DROP DEFAULT;

CREATE OR REPLACE FUNCTION compute_audit_event_hash()
RETURNS TRIGGER AS $$
DECLARE
  v_prev TEXT;
  v_canonical TEXT;
BEGIN
  IF current_setting('infinibay.audit_hash_chain_disabled', true) = 'true' THEN
    IF NEW."seq" IS NULL THEN
      NEW."seq" := nextval(pg_get_serial_sequence('"audit_events"', 'seq'));
    END IF;
    RETURN NEW;
  END IF;

  PERFORM pg_advisory_xact_lock(7391826450192837);

  IF NEW."seq" IS NULL THEN
    NEW."seq" := nextval(pg_get_serial_sequence('"audit_events"', 'seq'));
  END IF;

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
