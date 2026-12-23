-- HA & Multi-Node Phase 1 (Spec 01)
-- 1. Move default agentPort from 9443 to 9445 to avoid collision with infinigpu-host (:9443).
-- 2. Add fencing, lease, and Redfish/IPMI BMC fields to Node.
-- 3. Add HA opt-in, stranded flag, and failover timestamp to Machine.

ALTER TABLE "Node"
  ALTER COLUMN "agentPort" SET DEFAULT 9445,
  ADD COLUMN IF NOT EXISTS "haFencingMode" TEXT NOT NULL DEFAULT 'manual',
  ADD COLUMN IF NOT EXISTS "leaseExpiresAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "fencedAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "bmcEndpoint" TEXT,
  ADD COLUMN IF NOT EXISTS "bmcUsername" TEXT,
  ADD COLUMN IF NOT EXISTS "bmcSecretEnc" TEXT,
  ADD COLUMN IF NOT EXISTS "bmcSystemId" TEXT,
  ADD COLUMN IF NOT EXISTS "bmcInsecureSkipVerify" BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE "Machine"
  ADD COLUMN IF NOT EXISTS "haEnabled" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "haStranded" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "haLastFailoverAt" TIMESTAMP(3);

CREATE INDEX IF NOT EXISTS "Machine_haStranded_idx" ON "Machine"("haStranded");
