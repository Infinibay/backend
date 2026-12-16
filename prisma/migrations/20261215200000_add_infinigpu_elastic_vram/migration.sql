-- InfiniGPU elastic VRAM bounds on MachineConfiguration (idempotent)
ALTER TABLE "MachineConfiguration"
  ADD COLUMN IF NOT EXISTS "gpuVramMinMb" INTEGER,
  ADD COLUMN IF NOT EXISTS "gpuVramMaxMb" INTEGER;
