-- AlterTable: Department quotas, auto-sleep, advanced network policies, WireGuard VPN, shared storage
ALTER TABLE "Department"
  ADD COLUMN IF NOT EXISTS "maxVcpus" INTEGER,
  ADD COLUMN IF NOT EXISTS "maxRamGB" INTEGER,
  ADD COLUMN IF NOT EXISTS "maxVramGB" INTEGER,
  ADD COLUMN IF NOT EXISTS "maxStorageGB" INTEGER,
  ADD COLUMN IF NOT EXISTS "maxDesktops" INTEGER,
  ADD COLUMN IF NOT EXISTS "autoSleepEnabled" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "autoSleepIdleMinutes" INTEGER NOT NULL DEFAULT 30,
  ADD COLUMN IF NOT EXISTS "privateDnsEnabled" BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS "privateDnsDomain" TEXT,
  ADD COLUMN IF NOT EXISTS "vmIsolationEnabled" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "airGappedEnabled" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "vpnEnabled" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "vpnPort" INTEGER,
  ADD COLUMN IF NOT EXISTS "vpnPrivateKey" TEXT,
  ADD COLUMN IF NOT EXISTS "vpnPublicKey" TEXT,
  ADD COLUMN IF NOT EXISTS "vpnSubnet" TEXT,
  ADD COLUMN IF NOT EXISTS "sharedStorageEnabled" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "sharedStorageQuotaGB" INTEGER NOT NULL DEFAULT 100,
  ADD COLUMN IF NOT EXISTS "sharedStoragePath" TEXT;

-- CreateTable: DepartmentVpnPeer
CREATE TABLE IF NOT EXISTS "DepartmentVpnPeer" (
  "id" TEXT NOT NULL,
  "departmentId" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "publicKey" TEXT NOT NULL,
  "allowedIp" TEXT NOT NULL,
  "lastHandshakeAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "DepartmentVpnPeer_pkey" PRIMARY KEY ("id")
);

-- CreateTable: DepartmentDhcpReservation
CREATE TABLE IF NOT EXISTS "DepartmentDhcpReservation" (
  "id" TEXT NOT NULL,
  "departmentId" TEXT NOT NULL,
  "macAddress" TEXT NOT NULL,
  "ipAddress" TEXT NOT NULL,
  "hostname" TEXT,
  "machineId" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "DepartmentDhcpReservation_pkey" PRIMARY KEY ("id")
);

-- CreateTable: DepartmentPortForward
CREATE TABLE IF NOT EXISTS "DepartmentPortForward" (
  "id" TEXT NOT NULL,
  "departmentId" TEXT NOT NULL,
  "machineId" TEXT,
  "targetIp" TEXT NOT NULL,
  "targetPort" INTEGER NOT NULL,
  "hostPort" INTEGER NOT NULL,
  "protocol" TEXT NOT NULL DEFAULT 'tcp',
  "label" TEXT,
  "enabled" BOOLEAN NOT NULL DEFAULT true,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "DepartmentPortForward_pkey" PRIMARY KEY ("id")
);

-- Indexes & Unique constraints
CREATE UNIQUE INDEX IF NOT EXISTS "DepartmentVpnPeer_departmentId_allowedIp_key" ON "DepartmentVpnPeer"("departmentId", "allowedIp");
CREATE INDEX IF NOT EXISTS "DepartmentVpnPeer_departmentId_idx" ON "DepartmentVpnPeer"("departmentId");

CREATE UNIQUE INDEX IF NOT EXISTS "DepartmentDhcpReservation_departmentId_macAddress_key" ON "DepartmentDhcpReservation"("departmentId", "macAddress");
CREATE UNIQUE INDEX IF NOT EXISTS "DepartmentDhcpReservation_departmentId_ipAddress_key" ON "DepartmentDhcpReservation"("departmentId", "ipAddress");
CREATE INDEX IF NOT EXISTS "DepartmentDhcpReservation_departmentId_idx" ON "DepartmentDhcpReservation"("departmentId");

CREATE UNIQUE INDEX IF NOT EXISTS "DepartmentPortForward_hostPort_key" ON "DepartmentPortForward"("hostPort");
CREATE INDEX IF NOT EXISTS "DepartmentPortForward_departmentId_idx" ON "DepartmentPortForward"("departmentId");

-- Foreign Keys
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'DepartmentVpnPeer_departmentId_fkey') THEN
    ALTER TABLE "DepartmentVpnPeer" ADD CONSTRAINT "DepartmentVpnPeer_departmentId_fkey" FOREIGN KEY ("departmentId") REFERENCES "Department"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'DepartmentDhcpReservation_departmentId_fkey') THEN
    ALTER TABLE "DepartmentDhcpReservation" ADD CONSTRAINT "DepartmentDhcpReservation_departmentId_fkey" FOREIGN KEY ("departmentId") REFERENCES "Department"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'DepartmentPortForward_departmentId_fkey') THEN
    ALTER TABLE "DepartmentPortForward" ADD CONSTRAINT "DepartmentPortForward_departmentId_fkey" FOREIGN KEY ("departmentId") REFERENCES "Department"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;
