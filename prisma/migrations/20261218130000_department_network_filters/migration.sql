-- Per-department DNS & IP content/network filtering rules (block / redirect)
CREATE TABLE IF NOT EXISTS "DepartmentNetworkFilter" (
  "id" TEXT NOT NULL,
  "departmentId" TEXT NOT NULL,
  "target" TEXT NOT NULL,
  "targetType" TEXT NOT NULL,
  "action" TEXT NOT NULL,
  "redirectTo" TEXT,
  "category" TEXT,
  "note" TEXT,
  "enabled" BOOLEAN NOT NULL DEFAULT true,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "DepartmentNetworkFilter_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "DepartmentNetworkFilter_departmentId_fkey"
    FOREIGN KEY ("departmentId") REFERENCES "Department"("id")
    ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS "DepartmentNetworkFilter_departmentId_target_key"
  ON "DepartmentNetworkFilter"("departmentId", "target");

CREATE INDEX IF NOT EXISTS "DepartmentNetworkFilter_departmentId_enabled_idx"
  ON "DepartmentNetworkFilter"("departmentId", "enabled");
