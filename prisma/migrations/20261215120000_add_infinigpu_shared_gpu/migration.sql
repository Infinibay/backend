-- InfiniGPU shared GPU support on MachineConfiguration (idempotent)
ALTER TABLE "MachineConfiguration"
  ADD COLUMN IF NOT EXISTS "gpuMode" TEXT NOT NULL DEFAULT 'none',
  ADD COLUMN IF NOT EXISTS "gpuRenderNode" TEXT,
  ADD COLUMN IF NOT EXISTS "infinigpuStreamId" TEXT;
