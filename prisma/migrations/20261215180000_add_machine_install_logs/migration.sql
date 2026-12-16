-- CreateTable
CREATE TABLE IF NOT EXISTS "MachineInstallLog" (
    "id" TEXT NOT NULL,
    "machineId" TEXT NOT NULL,
    "phase" TEXT NOT NULL,
    "level" TEXT NOT NULL DEFAULT 'info',
    "source" TEXT NOT NULL DEFAULT 'host',
    "message" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "MachineInstallLog_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX IF NOT EXISTS "MachineInstallLog_machineId_createdAt_idx" ON "MachineInstallLog"("machineId", "createdAt");

-- AddForeignKey
DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'MachineInstallLog_machineId_fkey'
    ) THEN
        ALTER TABLE "MachineInstallLog"
        ADD CONSTRAINT "MachineInstallLog_machineId_fkey"
        FOREIGN KEY ("machineId") REFERENCES "Machine"("id")
        ON DELETE CASCADE ON UPDATE CASCADE;
    END IF;
END $$;
