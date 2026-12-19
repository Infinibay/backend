-- Add persisted, per-department unique DNS label on Machine
ALTER TABLE "Machine" ADD COLUMN IF NOT EXISTS "dnsHostname" TEXT;

-- Deterministically backfill existing machines ordered by creation time
DO $$
DECLARE
  rec RECORD;
  base_label TEXT;
  candidate TEXT;
  suffix TEXT;
  trimmed_base TEXT;
  counter INT;
  exists_flag BOOLEAN;
BEGIN
  FOR rec IN
    SELECT "id", "departmentId", "name"
    FROM "Machine"
    WHERE "departmentId" IS NOT NULL
      AND ("dnsHostname" IS NULL OR btrim("dnsHostname") = '')
    ORDER BY "departmentId" ASC, "createdAt" ASC, "id" ASC
  LOOP
    base_label := lower(COALESCE(rec."name", ''));
    base_label := regexp_replace(base_label, '[^a-z0-9-]+', '-', 'g');
    base_label := regexp_replace(base_label, '^-+|-+$', '', 'g');
    base_label := regexp_replace(left(base_label, 63), '-+$', '');
    IF base_label = '' THEN
      base_label := 'desktop';
    END IF;

    candidate := base_label;
    counter := 2;

    LOOP
      SELECT EXISTS(
        SELECT 1
        FROM "Machine"
        WHERE "departmentId" = rec."departmentId"
          AND "dnsHostname" = candidate
          AND "id" <> rec."id"
      ) INTO exists_flag;

      EXIT WHEN NOT exists_flag;

      suffix := '-' || counter::TEXT;
      trimmed_base := regexp_replace(left(base_label, GREATEST(1, 63 - length(suffix))), '-+$', '');
      IF trimmed_base = '' THEN
        trimmed_base := 'desktop';
      END IF;
      candidate := trimmed_base || suffix;
      counter := counter + 1;
    END LOOP;

    UPDATE "Machine"
    SET "dnsHostname" = candidate
    WHERE "id" = rec."id";
  END LOOP;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS "Machine_departmentId_dnsHostname_key"
  ON "Machine"("departmentId", "dnsHostname");
