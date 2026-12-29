import 'reflect-metadata'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { mockDeep, DeepMockProxy } from 'jest-mock-extended'
import type { PrismaClient } from '@prisma/client'

// Mock systeminformation before importing CreateMachineServiceV2
jest.mock('systeminformation', () => ({
  graphics: jest.fn(),
  cpu: jest.fn(() => ({ cores: 8 })),
  mem: jest.fn(() => ({ total: 16000000000 }))
}))

// Mock assertVmStopped so SnapshotServiceV2 tests run hermetically
const assertVmStoppedMock = jest.fn().mockResolvedValue(undefined)
jest.mock('@utils/assertVmStopped', () => ({
  assertVmStopped: (...args: any[]) => assertVmStoppedMock(...args)
}))

import * as si from 'systeminformation'
import { CreateMachineServiceV2 } from '@services/CreateMachineServiceV2'
import { GpuPoolManager } from '@services/gpu/GpuPoolManager'
import { CloudInitInstaller } from '@services/cloudInitInstaller'
import { KickstartInstaller } from '@services/kickstartInstaller'
import { UnattendedWindowsManager } from '@services/unattendedWindowsManager'
import { appendInstallLog } from '@services/installLogs/InstallLogService'
import { MachineLifecycleService } from '@services/machineLifecycleService'
import { SnapshotServiceV2 } from '@services/SnapshotServiceV2'
import { NonPersistentResetService } from '@services/pool/NonPersistentResetService'
import { GoldenImageService } from '@services/GoldenImageService'
import {
  BACKING_UP_STATUS,
  CAPTURING_STATUS,
  DELETING_STATUS,
  MOVING_STATUS,
  OFF_STATUS,
  REBUILDING_STATUS,
  RESTORING_STATUS,
  SNAPSHOTTING_STATUS
} from '@main/constants/machine-status'
import databaseMock from '@utils/database'

const mockPrisma = databaseMock as unknown as DeepMockProxy<PrismaClient>

describe('Backend P0/P1 Audit Regressions (GPU, Installers, Lifecycle, Snapshots, Golden Images)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    assertVmStoppedMock.mockResolvedValue(undefined)
  })

  describe('CreateMachineServiceV2 — Intel GPU vendor & non-hardcoded diskFormat', () => {
    it('includes Intel Corporation in ALLOWED_GPU_VENDORS', async () => {
      ;(si.graphics as jest.Mock).mockResolvedValue({
        controllers: [
          { vendor: 'Intel Corporation', model: 'Arc A770', busAddress: '0000:03:00.0', vram: 16384 },
          { vendor: 'NVIDIA Corporation', model: 'RTX 4090', busAddress: '0000:01:00.0', vram: 24576 },
          { vendor: 'Advanced Micro Devices, Inc. [AMD/ATI]', model: 'RX 7900', busAddress: '0000:02:00.0', vram: 24576 }
        ]
      })

      const svc = new CreateMachineServiceV2(mockDeep<PrismaClient>())
      const gpus = await svc.getGraphicsInfo()

      expect(gpus.map((g) => g.vendor)).toEqual(
        expect.arrayContaining(['Intel Corporation', 'NVIDIA Corporation', 'Advanced Micro Devices, Inc. [AMD/ATI]'])
      )
    })

    it('derives diskFormat from goldenImage.baseDiskPath (or leaves undefined when not cloning) instead of hardcoding hdi', async () => {
      const prisma = mockDeep<PrismaClient>()
      prisma.department.findUnique.mockResolvedValue({
        id: 'dept-1',
        name: 'Default',
        bridgeName: 'infinibr-1',
        ipSubnet: '10.10.1.0/24',
        gatewayIp: '10.10.1.1'
      } as any)
      const svc = new CreateMachineServiceV2(prisma)
      jest.spyOn((svc as any).departmentNetworkService, 'ensureDepartmentBridgeReady').mockResolvedValue('infinibr-1')
      jest.spyOn(svc as any, 'findAvailablePort').mockResolvedValue(5901)
      jest.spyOn(svc as any, 'getOSIsoPath').mockResolvedValue('/tmp/ubuntu.iso')
      jest.spyOn(svc as any, 'createUnattendedManager').mockResolvedValue({
        generateNewImage: jest.fn().mockResolvedValue('/tmp/test-unattended.iso')
      })

      const baseMachine: any = {
        id: 'vm-1',
        name: 'Desktop',
        internalName: 'vm-1',
        departmentId: 'dept-1',
        os: 'ubuntu',
        cpuCores: 4,
        ramGB: 8,
        diskSizeGB: 50,
        gpuPciAddress: null
      }

      const baseConfig: any = {
        id: 'cfg-1',
        machineId: 'vm-1',
        bridgeName: 'infinibr-1',
        graphicPort: 5901,
        graphicPassword: 'secret',
        graphicHost: '0.0.0.0',
        graphicProtocol: 'spice',
        gpuMode: 'none'
      }

      const freshCfg = await (svc as any).buildVMConfig(
        baseMachine,
        null,
        null,
        baseConfig,
        'ubuntu',
        'Pass123!',
        [],
        []
      )
      expect(freshCfg.disks[0].format).toBeUndefined()

      const qcowCloneCfg = await (svc as any).buildVMConfig(
        baseMachine,
        null,
        { id: 'gi-1', baseDiskPath: '/var/lib/infinibay/golden/ubuntu.qcow2' },
        baseConfig,
        'ubuntu',
        'Pass123!',
        [],
        []
      )
      expect(qcowCloneCfg.disks[0].format).toBe('qcow2')

      const hdiCloneCfg = await (svc as any).buildVMConfig(
        baseMachine,
        null,
        { id: 'gi-2', baseDiskPath: '/var/lib/infinibay/golden/ubuntu.hdi' },
        baseConfig,
        'ubuntu',
        'Pass123!',
        [],
        []
      )
      expect(hdiCloneCfg.disks[0].format).toBe('hdi')
    })
  })

  describe('GpuPoolManager — hybrid GPU prioritization & AMD sysfs fallback', () => {
    it('allocateRenderNode prioritizes GPUs with vramUsableMb > 0 ahead of vramUsableMb === 0 nodes', async () => {
      const prevEnabled = process.env.INFINIGPU_ENABLED
      process.env.INFINIGPU_ENABLED = 'true'
      try {
        const mgr = new GpuPoolManager()
        jest.spyOn(mgr, 'listSharedGpus').mockResolvedValue([
          {
            renderNode: 'renderD128',
            nodeName: 'renderD128',
            pciBus: '0000:00:02.0',
            vendor: 'Intel Corporation',
            model: 'Hidden iGPU',
            sharedReady: true,
            vramTotalMb: 0,
            vramUsedMb: 0,
            vramUsableMb: 0,
            vramReservedMinMb: 0,
            vramAllocatedCurrentMb: 0,
            vramBurstFreeMb: 0,
            utilizationPercent: 0,
            activeVmCount: 0,
            maxSharedVms: 4
          },
          {
            renderNode: 'renderD129',
            nodeName: 'renderD129',
            pciBus: '0000:01:00.0',
            vendor: 'NVIDIA Corporation',
            model: 'Discrete dGPU',
            sharedReady: true,
            vramTotalMb: 16384,
            vramUsedMb: 2048,
            vramUsableMb: 14336,
            vramReservedMinMb: 1024,
            vramAllocatedCurrentMb: 2048,
            vramBurstFreeMb: 12288,
            utilizationPercent: 10,
            activeVmCount: 1,
            maxSharedVms: 4
          }
        ])

        const allocation = await mgr.allocateRenderNode()
        expect(allocation).toBe('renderD129')
      } finally {
        if (prevEnabled === undefined) delete process.env.INFINIGPU_ENABLED
        else process.env.INFINIGPU_ENABLED = prevEnabled
      }
    })

    it('reads AMD sysfs VRAM & busy metrics in listSharedGpus() when daemon/nvidia metrics are absent', async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'amd-sysfs-test-'))
      const driDir = path.join(tmpDir, 'dri')
      const sysDevDir = path.join(tmpDir, 'sysdev')
      fs.mkdirSync(driDir)
      fs.mkdirSync(sysDevDir)
      fs.writeFileSync(path.join(driDir, 'renderD128'), '')
      fs.writeFileSync(path.join(sysDevDir, 'vendor'), '0x1002\n')
      fs.writeFileSync(path.join(sysDevDir, 'mem_info_vram_total'), String(8192 * 1024 * 1024))
      fs.writeFileSync(path.join(sysDevDir, 'mem_info_vram_used'), String(1024 * 1024 * 1024))
      fs.writeFileSync(path.join(sysDevDir, 'gpu_busy_percent'), '37\n')

      const prevDri = process.env.INFINIGPU_DRI_DIR
      process.env.INFINIGPU_DRI_DIR = driDir
      try {
        const mgr = new GpuPoolManager()
        jest.spyOn(mgr as any, 'queryNvidiaSmi').mockReturnValue(new Map())
        jest.spyOn(mgr as any, 'resolvePciBusForRenderNode').mockReturnValue({
          pciBus: '0000:03:00.0',
          sysDeviceDir: sysDevDir
        })

        const gpus = await mgr.listSharedGpus()
        expect(gpus).toHaveLength(1)
        expect(gpus[0]).toMatchObject({
          pciBus: '0000:03:00.0',
          vramTotalMb: 8192,
          vramUsedMb: 1024,
          utilizationPercent: 37
        })
      } finally {
        if (prevDri === undefined) delete process.env.INFINIGPU_DRI_DIR
        else process.env.INFINIGPU_DRI_DIR = prevDri
        fs.rmSync(tmpDir, { recursive: true, force: true })
      }
    })
  })

  describe('CloudInitInstaller — offline non-fatal, filename sanitizer, deferred Helios', () => {
    it('marks network wait, apt-get, and post_install.py non-fatal (|| true) and defers Helios to first-boot', () => {
      const installer = new CloudInitInstaller('ubuntu', 'Pass123!', [], 'vm-ubu-1')
      const cmds: string[] = (installer as any).generateLateCommands()
      const joined = cmds.join('\n')

      expect(joined).toContain('wait-for-network.sh 15 1 || true')
      expect(joined).toMatch(/apt-get update \|\| true/)
      expect(joined).toMatch(/apt-get install -y .* \|\| true/)
      expect(joined).toContain('curtin in-target -- /var/lib/cloud/scripts/per-instance/post_install.py || true')
      // Helios must NOT be invoked synchronously inside curtin in-target (live ISO kernel mismatch)
      expect(joined).not.toContain('curtin in-target -- /var/lib/cloud/scripts/per-instance/install_helios_guest.sh')
    })

    it('uses identical filename sanitization in generateAppScriptCommands and generateMasterInstallScript', () => {
      const apps: any[] = [
        {
          id: 'app-1',
          name: 'Visual Studio (Code) 2.0',
          os: ['ubuntu'],
          installCommand: { ubuntu: 'echo install-vscode' },
          parameters: {}
        }
      ]
      const installer = new CloudInitInstaller('ubuntu', 'Pass123!', apps, 'vm-ubu-2')
      const appCmds = (installer as any).generateAppScriptCommands().join('\n')
      const masterScript: string = (installer as any).generateMasterInstallScript()

      const expectedFilename = 'install_Visual_Studio_Code_2_0.sh'
      expect(appCmds).toContain(expectedFilename)
      expect(masterScript).toContain(expectedFilename)
    })
  })

  describe('InstallLogService & installer templates — post_install_complete must not prematurely mark setupComplete', () => {
    it('does NOT flip setupComplete = true on phase=post_install_complete even with "post-installation completed" message', async () => {
      ;(mockPrisma as any).machineInstallLog = { create: jest.fn().mockResolvedValue({}) }
      mockPrisma.machineConfiguration.updateMany.mockResolvedValue({ count: 1 } as any)

      await appendInstallLog({
        machineId: 'vm-ubu-1',
        phase: 'post_install_complete',
        level: 'info',
        source: 'ubuntu',
        message: 'Ubuntu post-installation completed, rebooting into installed OS'
      })

      expect(mockPrisma.machineConfiguration.updateMany).not.toHaveBeenCalled()
    })

    it('DOES flip setupComplete = true on phase=complete', async () => {
      ;(mockPrisma as any).machineInstallLog = { create: jest.fn().mockResolvedValue({}) }
      mockPrisma.machineConfiguration.updateMany.mockResolvedValue({ count: 0 } as any)

      await appendInstallLog({
        machineId: 'vm-ubu-1',
        phase: 'complete',
        level: 'info',
        source: 'ubuntu',
        message: 'Installation complete'
      })

      expect(mockPrisma.machineConfiguration.updateMany).toHaveBeenCalledWith({
        where: { machineId: 'vm-ubu-1', setupComplete: { not: true } },
        data: { setupComplete: true }
      })
    })

    it('post_install.py.eta and redhat_kickstart.cfg.eta emit post_install_complete (not complete)', () => {
      const tplDir = path.resolve(__dirname, '../../../app/templates')
      const postInstall = fs.readFileSync(path.join(tplDir, 'post_install.py.eta'), 'utf8')
      const kickstart = fs.readFileSync(path.join(tplDir, 'redhat_kickstart.cfg.eta'), 'utf8')

      expect(postInstall).toContain('"post_install_complete"')
      expect(kickstart).toContain('post_install_complete')
    })
  })

  describe('UnattendedWindowsManager — gateway-wait retry loop & INFINIBAY_BASE_DIR', () => {
    it('stages OEM download scripts with gateway wait + 5-attempt retry + backoff', () => {
      const mgr = new UnattendedWindowsManager(11, 'admin', 'Secret123!', undefined, [], 'vm-win-1')
      const cmds = (mgr as any).getFirstLogonCommands()
      const oemScripts: Map<string, string> = (mgr as any).oemScripts

      const cmdJson = JSON.stringify(cmds)
      expect(cmdJson).toContain('download-infiniservice-binary.ps1')
      expect(cmdJson).toContain('download-infiniservice-script.ps1')

      const agentScript = oemScripts.get('download-infiniservice-binary.ps1') || ''
      const installScript = oemScripts.get('download-infiniservice-script.ps1') || ''
      for (const script of [agentScript, installScript]) {
        expect(script).toContain('Get-NetRoute')
        expect(script).toContain('for ($w = 1; $w -le 15; $w++)')
        expect(script).toContain('$maxAttempts = 5')
        expect(script).toContain('$delaySec = [Math]::Min($delaySec * 2, 30)')
      }
    })

    it('derives heliosBundleSrc from process.env.INFINIBAY_BASE_DIR instead of hardcoded /opt/infinibay', () => {
      const srcPath = path.resolve(__dirname, '../../../app/services/unattendedWindowsManager.ts')
      const src = fs.readFileSync(srcPath, 'utf8')
      expect(src).toContain("process.env.INFINIBAY_BASE_DIR ?? '/opt/infinibay'")
      expect(src).not.toContain("const heliosBundleSrc = '/opt/infinibay/helios-guest-win'")
    })
  })

  describe('KickstartInstaller — {{key}} parameter substitution & shell-escaped app.name', () => {
    it('substitutes {{key}} placeholders and single-quote-escapes app.name', async () => {
      const apps: any[] = [
        {
          id: 'app-ks-1',
          name: "My App $(rm -rf /) 'quoted'",
          os: ['fedora'],
          installCommand: { fedora: 'dnf install -y {{pkg}} --releasever={{ver}}' },
          parameters: { pkg: 'htop', ver: '41' }
        }
      ]
      const ks = new KickstartInstaller('ops', 'Secret123!', apps, 'vm-fed-1')
      const output: string = await (ks as any).generateApplicationsConfig()

      expect(output).toContain('dnf install -y htop --releasever=41')
      expect(output).not.toContain('{{pkg}}')
      expect(output).not.toContain('{{ver}}')
      // Single-quoted so $(...) is never evaluated by bash
      expect(output).toContain("'My App $(rm -rf /) '\\''quoted'\\'''")
    })
  })

  describe('MachineLifecycleService.destroyMachine — blocks all active-op statuses', () => {
    const BLOCKED_STATUSES = [
      DELETING_STATUS,
      REBUILDING_STATUS,
      MOVING_STATUS,
      BACKING_UP_STATUS,
      RESTORING_STATUS,
      SNAPSHOTTING_STATUS,
      CAPTURING_STATUS
    ]

    for (const activeStatus of BLOCKED_STATUSES) {
      it(`blocks destroyMachine when machine is in '${activeStatus}'`, async () => {
        const prisma = mockDeep<PrismaClient>()
        prisma.machine.findFirst.mockResolvedValue({
          id: 'vm-busy',
          internalName: 'vm-busy',
          status: activeStatus,
          configuration: null
        } as any)
        prisma.machine.updateMany.mockResolvedValue({ count: 0 } as any)

        const svc = new MachineLifecycleService(prisma, { id: 'u-admin', role: 'SUPER_ADMIN' } as any)
        const res = await svc.destroyMachine('vm-busy')

        expect(res.success).toBe(false)
        expect(prisma.machine.updateMany).toHaveBeenCalledWith(
          expect.objectContaining({
            where: expect.objectContaining({
              id: 'vm-busy',
              status: { notIn: expect.arrayContaining(BLOCKED_STATUSES) }
            })
          })
        )
      })
    }
  })

  describe('SnapshotServiceV2.deleteSnapshot — atomic SNAPSHOTTING_STATUS claim & assertVmStopped()', () => {
    it('claims SNAPSHOTTING_STATUS, calls assertVmStopped(), deletes snapshot, and releases marker in finally', async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'snap-del-test-'))
      const fakeDisk = path.join(tmpDir, 'vm-1.qcow2')
      fs.writeFileSync(fakeDisk, 'qcow2')

      try {
        const prisma = mockDeep<PrismaClient>()
        prisma.machine.findUnique.mockResolvedValue({
          id: 'vm-1',
          internalName: 'vm-1',
          status: OFF_STATUS,
          configuration: { diskPaths: [fakeDisk] }
        } as any)
        prisma.machine.updateMany.mockResolvedValue({ count: 1 } as any)

        const svc = new SnapshotServiceV2(prisma)
        jest.spyOn(svc as any, 'getDiskPath').mockReturnValue(fakeDisk)
        const delSnapSpy = jest.spyOn((svc as any).snapshotManager, 'deleteSnapshot').mockResolvedValue(undefined)

        const res = await svc.deleteSnapshot('vm-1', 'before-upgrade')
        expect(res.success).toBe(true)

        expect(prisma.machine.updateMany).toHaveBeenCalledWith({
          where: { id: 'vm-1', status: { in: [OFF_STATUS, 'error'] } },
          data: { status: SNAPSHOTTING_STATUS }
        })
        expect(assertVmStoppedMock).toHaveBeenCalledWith(prisma, 'vm-1')
        expect(delSnapSpy).toHaveBeenCalledWith(fakeDisk, 'before-upgrade')
        expect(prisma.machine.updateMany).toHaveBeenCalledWith({
          where: { id: 'vm-1', status: SNAPSHOTTING_STATUS },
          data: { status: OFF_STATUS }
        })
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true })
      }
    })

    it('refuses deleteSnapshot when atomic claim returns count 0 (concurrent op or running VM)', async () => {
      const prisma = mockDeep<PrismaClient>()
      prisma.machine.findUnique.mockResolvedValue({
        id: 'vm-1',
        internalName: 'vm-1',
        status: OFF_STATUS,
        configuration: { diskPaths: ['/disks/vm-1.qcow2'] }
      } as any)
      prisma.machine.updateMany.mockResolvedValue({ count: 0 } as any)

      const svc = new SnapshotServiceV2(prisma)
      const res = await svc.deleteSnapshot('vm-1', 'before-upgrade')
      expect(res.success).toBe(false)
      expect(assertVmStoppedMock).not.toHaveBeenCalled()
    })
  })

  describe('NonPersistentResetService — unlinks stale .hdi.data when fresh clone has no .data plane', () => {
    it('unlinks stale ${deltaPath}.data before renaming tmpPath over deltaPath', async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'np-reset-test-'))
      try {
        const backingPath = path.join(tmpDir, 'base.hdi')
        const deltaPath = path.join(tmpDir, 'vm-1.hdi')
        const staleDataPath = `${deltaPath}.data`
        fs.writeFileSync(backingPath, 'backing')
        fs.writeFileSync(deltaPath, 'old-header')
        fs.writeFileSync(staleDataPath, 'stale-data-blocks')

        const core = await import('@infinibay/core')
        const createImgSpy = jest.spyOn(core.QemuImgService.prototype, 'createImage').mockImplementation(async (opts: any) => {
          // Simulate thin HDI clone creating ONLY header (no .data file)
          fs.writeFileSync(opts.path, 'fresh-header')
        })

        const prisma = mockDeep<PrismaClient>()
        prisma.machine.findUnique.mockResolvedValue({
          id: 'vm-1',
          internalName: 'vm-1',
          status: OFF_STATUS,
          diskSizeGB: 50,
          poolId: 'pool-1',
          configuration: { diskPaths: [deltaPath] },
          pool: {
            id: 'pool-1',
            type: 'non-persistent',
            resetOnLogoff: true,
            goldenImage: { baseDiskPath: backingPath }
          }
        } as any)
        prisma.machine.updateMany.mockResolvedValue({ count: 1 } as any)
        prisma.machine.update.mockResolvedValue({} as any)

        const svc = new NonPersistentResetService(prisma)
        await svc.handleShutdown('vm-1')

        expect(fs.readFileSync(deltaPath, 'utf8')).toBe('fresh-header')
        expect(fs.existsSync(staleDataPath)).toBe(false)
        createImgSpy.mockRestore()
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true })
      }
    })
  })

  describe('GoldenImageService — retryBuild validation order & .hdi/.qcow2 extension preservation', () => {
    it('retryBuild rejects non-automated golden images BEFORE mutating DB status to building', async () => {
      const prisma = mockDeep<PrismaClient>()
      prisma.goldenImage.findUnique.mockResolvedValue({
        id: 'gi-manual-1',
        status: 'failed',
        sourceType: 'captured',
        sourceTemplateId: null
      } as any)

      const svc = new GoldenImageService(prisma, {} as any)
      await expect(svc.retryBuild('gi-manual-1')).rejects.toThrow(/automated/i)
      expect(prisma.goldenImage.update).not.toHaveBeenCalled()
    })

    it('runCaptureFromMachineInner preserves .hdi vs .qcow2 extension from sourceDisk', () => {
      const srcPath = path.resolve(__dirname, '../../../app/services/GoldenImageService.ts')
      const src = fs.readFileSync(srcPath, 'utf8')
      expect(src).toContain("const isHdiSource = sourceDisk.toLowerCase().endsWith('.hdi')")
      expect(src).toContain("const diskExt = isHdiSource ? 'hdi' : 'qcow2'")
    })
  })
})
