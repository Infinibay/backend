/**
 * CreateMachineServiceV2 - VM creation using infinization.
 *
 * This service replaces the libvirt-based CreateMachineService with
 * infinization, providing direct QEMU management via QMP protocol.
 *
 * Key differences from V1:
 * - Uses QemuImgService instead of libvirt StoragePool/StorageVol
 * - Uses QemuCommandBuilder instead of XMLGenerator
 * - Uses NftablesService instead of libvirt nwfilters
 * - Uses QemuProcess for direct QEMU process management
 *
 * @example
 * ```typescript
 * const service = new CreateMachineServiceV2(prisma)
 * const result = await service.create(machine, username, password, productKey, pciBus)
 * ```
 */

import fs from 'fs'
import path from 'path'
import {
  allocateIpForMachine,
  buildHyperionNetworkSecurityConfig
} from './network/DepartmentIpamService'
import crypto from 'crypto'
import { pipeline } from 'stream/promises'
import { Readable } from 'stream'
import { execFileSync } from 'child_process'
import si from 'systeminformation'
import portfinder from 'portfinder'

import { PrismaClient, Machine, MachineTemplate, MachineConfiguration, GoldenImage } from '@prisma/client'

type TemplateWithGoldenImage = MachineTemplate & { goldenImage: GoldenImage | null }
import {
  VMCreateConfig,
  DiskConfig,
  getHypervisorKind
} from '@infinibay/core'

import { Logger } from 'winston'
import logger from '@main/logger'
import { getCoreSocketDir, isCoreSandboxDisabled } from '@main/config/env'
import { getInfinizationConfig } from '@services/InfinizationService'
import { NodeDispatcher } from '@services/node/NodeDispatcher'
import { assertValidAutoinstallUsername } from '@services/install/usernameValidation'
import { DepartmentNetworkService } from '@services/network/DepartmentNetworkService'
import { UnattendedManagerBase } from '@services/unattendedManagerBase'
import { KickstartInstaller } from '@services/kickstartInstaller'
import { CloudInitInstaller } from '@services/cloudInitInstaller'
import { UnattendedWindowsManager } from '@services/unattendedWindowsManager'
import { resolveOsProfile } from '@services/install/osProfiles'
import { parseInstallSources } from '@services/install/installSources'
import {
  GpuPoolManager,
  DEFAULT_VM_VRAM_MIN_MB,
  DEFAULT_VM_VRAM_MAX_MB
} from '@services/gpu/GpuPoolManager'
import * as net from 'net'
import { notifyHostDaemonAttach } from '@services/console/InfiniGpuSessionManager'
import { appendInstallLog } from '@services/installLogs/InstallLogService'

/**
 * Resolves CD-ROM mount order for unattended OS installs:
 * - Windows secondary seed (`baseIsoFirst = true`): untouched signed base ISO on `cdrom0`
 *   (so Microsoft `cdboot.efi` never hits `EFI_NO_MAPPING`), plain data seed ISO on `cdrom1`,
 *   and schedules HyperionCtl PS/2 Enter boot-prompt acknowledgement.
 * - Ubuntu / Fedora secondary seed (`baseIsoFirst = false`): tiny UEFI GRUB seed ISO on `cdrom0`,
 *   untouched base OS ISO on `cdrom1`.
 * - Legacy repacked ISO (`secondarySeedMode = false`): repacked ISO on `cdrom0`, no extra CD-ROM.
 */
export function resolveUnattendedCdromLayout (
  baseIsoPath: string,
  generatedIso: string,
  secondarySeedMode: boolean,
  baseIsoFirst: boolean
): { isoPath: string; extraCdroms: string[]; windowsBootPromptAckNeeded: boolean } {
  if (secondarySeedMode && baseIsoPath && generatedIso !== baseIsoPath) {
    if (baseIsoFirst) {
      return {
        isoPath: baseIsoPath,
        extraCdroms: [generatedIso],
        windowsBootPromptAckNeeded: true
      }
    }
    return {
      isoPath: generatedIso,
      extraCdroms: [baseIsoPath],
      windowsBootPromptAckNeeded: false
    }
  }
  return {
    isoPath: generatedIso,
    extraCdroms: [],
    windowsBootPromptAckNeeded: false
  }
}

/**
 * Builds the HyperionCtl NDJSON RPC frames to press and release PS/2 Enter
 * (XT scancode 0x1C = 28) in order to acknowledge Microsoft's "Press any key
 * to boot from CD or DVD..." UEFI prompt on an untouched Windows ISO (`cdrom0`).
 */
export function buildWindowsBootAckRpcFrames (seq: number): [string, string] {
  const press = JSON.stringify({
    id: `win-boot-ack-${seq}-down`,
    op: 'vm.inject_input',
    kind: 'key',
    scancode: 28,
    pressed: true
  }) + '\n'
  const release = JSON.stringify({
    id: `win-boot-ack-${seq}-up`,
    op: 'vm.inject_input',
    kind: 'key',
    scancode: 28,
    pressed: false
  }) + '\n'
  return [press, release]
}

/**
 * Non-blocking pulse of PS/2 Enter over HyperionCtl during the initial ~7s UEFI
 * CD-ROM boot window so untouched Microsoft Windows ISOs pass the "Press any key
 * to boot from CD or DVD..." prompt automatically with zero ISO repacking.
 */
function scheduleWindowsBootPromptAck (ctlSocketPath: string, machineId: string, log: Logger): void {
  const pulseDelaysMs = [1200, 2000, 2800, 3600, 4400, 5200, 6200]
  const sendOnePulse = (seq: number): void => {
    try {
      if (!fs.existsSync(ctlSocketPath)) return
      const [pressFrame, releaseFrame] = buildWindowsBootAckRpcFrames(seq)
      const sock = net.createConnection(ctlSocketPath)
      sock.setTimeout(1000)
      sock.on('error', () => { sock.destroy() })
      sock.on('timeout', () => { sock.destroy() })
      sock.on('connect', () => {
        sock.write(pressFrame)
        const relTimer = setTimeout(() => {
          try {
            if (!sock.destroyed) {
              sock.write(releaseFrame)
              sock.end()
            }
          } catch {
            sock.destroy()
          }
        }, 45)
        relTimer.unref()
      })
    } catch (err: any) {
      log.debug(`[win-boot-ack] pulse ${seq} skipped for ${machineId}: ${err?.message ?? err}`)
    }
  }

  for (let i = 0; i < pulseDelaysMs.length; i++) {
    const timer = setTimeout(() => sendOnePulse(i + 1), pulseDelaysMs[i])
    timer.unref()
  }
}

const ALLOWED_GPU_VENDORS = [
  'NVIDIA Corporation',
  'Advanced Micro Devices, Inc. [AMD/ATI]',
  'Intel Corporation'
]

const DEFAULT_VIRTIO_WIN_ISO_URL =
  'https://fedorapeople.org/groups/virt/virtio-win/direct-downloads/stable-virtio/virtio-win.iso'
let pendingVirtioDownload: Promise<string | undefined> | null = null

/**
 * Result of VM creation
 */
export interface CreateMachineResult {
  success: boolean
  vmId: string
  displayPort: number
  displayPassword?: string
  error?: string
}

export class CreateMachineServiceV2 {
  private prisma: PrismaClient
  private debug: Logger
  private departmentNetworkService: DepartmentNetworkService
  // Path of the unattended ISO generated for this create (if any). Captured in
  // buildVMConfig so rollback can delete it by exact path on failure — the random
  // generated filenames have no vmId prefix to scan for.
  private generatedIsoPath?: string
  // True when Windows is booting an untouched base ISO on cdrom0 with a plain
  // secondary seed ISO on cdrom1 (requires Hyperion PS/2 Enter ack during UEFI boot).
  private windowsBootPromptAckNeeded: boolean = false

  private dispatcher: NodeDispatcher

  constructor (prisma: PrismaClient, dispatcher?: NodeDispatcher) {
    this.debug = logger.child({ module: 'create-machine-v2' })
    this.prisma = prisma
    this.departmentNetworkService = new DepartmentNetworkService(prisma)
    // Multi-node routing: createVM (and rollback stop) run on the node that OWNS
    // the VM (Machine.nodeId). On a single-node cluster this resolves to the
    // local infinization, unchanged.
    this.dispatcher = dispatcher ?? new NodeDispatcher(prisma)
  }

  /**
   * Creates and starts a new VM using infinization.
   *
   * @param machine - Machine record from database
   * @param username - Username for unattended installation
   * @param password - Password for unattended installation
   * @param productKey - Windows product key (optional)
   * @param pciBus - GPU PCI address for passthrough (optional)
   * @param locale - Locale for unattended installation (e.g., 'en_US.UTF-8')
   * @param keyboard - Keyboard layout for unattended installation (e.g., 'us')
   * @param timezone - Timezone for unattended installation (e.g., 'America/New_York')
   * @returns Promise<boolean> indicating success
   */
  async create (
    machine: Machine,
    username: string,
    password: string,
    productKey: string | undefined,
    pciBus: string | null,
    locale: string,
    keyboard: string,
    timezone: string,
    goldenImageId: string | null = null,
    gpuMode?: 'none' | 'vfio' | 'shared',
    gpuRenderNode?: string | null,
    gpuVramMinMb?: number | null,
    gpuVramMaxMb?: number | null,
    gpuDriverMode?: 'legacy' | 'helios-wddm'
  ): Promise<boolean> {
    this.debug.debug(`Creating machine ${machine.name} using infinization`)

    const hypervisor = getHypervisorKind()
    // Deterministic disk path (infinization names disk0 `${internalName}.qcow2`
    // in diskDir for both QEMU and Hyperion, which natively supports QCOW2 v2/v3
    // + backing-file chains alongside raw images). Computed up front — and in
    // scope for the catch — because infinization deliberately does NOT delete
    // the disk on failure and the backend only persists diskPaths to the DB on
    // success, so rollback must unlink this known path itself.
    const defaultDiskExt = hypervisor === 'hyperion' ? 'hdi' : 'qcow2'
    const expectedDiskPath = path.join(getInfinizationConfig().diskDir, `${machine.internalName}.${defaultDiskExt}`)
    let currentPhase = 'init'

    try {
      await appendInstallLog({
        machineId: machine.id,
        phase: 'init',
        level: 'info',
        source: 'host',
        message: `Initializing VM creation for "${machine.name}" (os=${machine.os})`
      })

      // Fetch template up front so blueprint-level InfiniGPU profile
      // (gpuEnabled / gpuMode / gpuVramMinMb / gpuVramMaxMb) propagates
      // cleanly into GPU allocation when the caller didn't explicitly override it.
      const template = await this.fetchMachineTemplate(machine)
      const templateGpuMode =
        template?.gpuEnabled && (template.gpuMode === 'shared' || template.gpuMode === 'vfio')
          ? template.gpuMode
          : undefined

      // Resolve effective GPU mode (explicit override > blueprint GPU profile > pciBus > 'none')
      const requestedGpuMode: 'none' | 'vfio' | 'shared' =
        gpuMode ?? templateGpuMode ?? (pciBus ? 'vfio' : 'none')
      const requestedVramMinMb = gpuVramMinMb ?? (template?.gpuEnabled ? template.gpuVramMinMb : null)
      const requestedVramMaxMb = gpuVramMaxMb ?? (template?.gpuEnabled ? template.gpuVramMaxMb : null)

      let effectiveGpuMode: 'none' | 'vfio' | 'shared' = requestedGpuMode
      let allocatedRenderNode: string | null = null
      let persistedGpuVramMinMb: number | null = null
      let persistedGpuVramMaxMb: number | null = null
      let effectiveVfioPciBus: string | null = requestedGpuMode === 'vfio' ? pciBus : null

      // Validate preconditions
      this.validatePreconditions(machine)
      currentPhase = 'gpu_allocation'
      if (requestedGpuMode === 'shared') {
        const minVramMb = requestedVramMinMb ?? DEFAULT_VM_VRAM_MIN_MB
        const maxVramMb = requestedVramMaxMb ?? Math.max(minVramMb, DEFAULT_VM_VRAM_MAX_MB)
        if (!Number.isInteger(minVramMb) || !Number.isInteger(maxVramMb) || minVramMb < 512 || minVramMb > maxVramMb) {
          throw new Error('Invalid GPU VRAM bounds: require integers with 512 <= gpuVramMinMb <= gpuVramMaxMb')
        }

        // Shared GPU (InfiniGPU): bypass VFIO-only check and allocate a DRM render node
        const poolManager = new GpuPoolManager(this.prisma)
        allocatedRenderNode = await poolManager.allocateRenderNode(gpuRenderNode ?? pciBus, minVramMb)
        if (!allocatedRenderNode) {
          this.debug.warn(
            `No shared GPU slot available for VM ${machine.name} (requested=${gpuRenderNode ?? pciBus ?? 'auto'}, minVram=${minVramMb}MB); falling back cleanly to SPICE`
          )
          effectiveGpuMode = 'none'
          await appendInstallLog({
            machineId: machine.id,
            phase: 'gpu_allocation',
            level: 'warn',
            source: 'host',
            message: `No shared GPU slot available (requested=${gpuRenderNode ?? pciBus ?? 'auto'}, minVram=${minVramMb}MB); falling back to SPICE display`
          })
        } else {
          persistedGpuVramMinMb = minVramMb
          persistedGpuVramMaxMb = maxVramMb
          await appendInstallLog({
            machineId: machine.id,
            phase: 'gpu_allocation',
            level: 'info',
            source: 'host',
            message: `Allocated shared GPU render node ${allocatedRenderNode} (elastic VRAM: min=${minVramMb}MB, max=${maxVramMb}MB)`
          })
        }
      } else {
        this.validateGpuPassthrough(effectiveVfioPciBus)
        await appendInstallLog({
          machineId: machine.id,
          phase: 'gpu_allocation',
          level: 'info',
          source: 'host',
          message: effectiveVfioPciBus
            ? `Validated VFIO GPU passthrough for PCI device ${effectiveVfioPciBus}`
            : 'No GPU passthrough requested (display mode: SPICE)'
        })
      }

      // Fetch remaining related data (template already fetched above for GPU profile)
      // Resolve the golden image this VM clones from. An explicit override
      // (pool provisioning passes the pool's golden image) wins over the
      // blueprint's own; otherwise fall back to the template's. This is the
      // single source of truth for the linked-clone-vs-ISO-install decision.
      const goldenImage = await this.resolveGoldenImage(template, goldenImageId)
      const configuration = await this.fetchMachineConfiguration(machine)
      const applications = await this.fetchMachineApplications(machine)
      const scripts = await this.fetchMachineScripts(machine)

      // Resolve the executor for the node that OWNS this VM (local or remote).
      const executor = await this.dispatcher.executorFor(machine.id)

      // Prepare VM configuration
      currentPhase = 'iso_generation'
      const vmConfig = await this.buildVMConfig(
        machine,
        template,
        goldenImage,
        configuration,
        username,
        password,
        productKey,
        applications,
        scripts,
        effectiveVfioPciBus,
        locale,
        keyboard,
        timezone,
        effectiveGpuMode,
        allocatedRenderNode,
        persistedGpuVramMinMb,
        persistedGpuVramMaxMb,
        gpuDriverMode
      )

      // Create and start VM via infinization (on the owning node)
      currentPhase = 'qemu_start'
      await appendInstallLog({
        machineId: machine.id,
        phase: 'qemu_start',
        level: 'info',
        source: 'qemu',
        message: `Starting QEMU process (vCPU=${vmConfig.cpuCores}, RAM=${vmConfig.ramGB}GB, display=${vmConfig.displayType}:${vmConfig.displayPort}, bridge=${vmConfig.bridge})`
      })
      this.debug.debug('Creating VM via infinization')
      const result = await executor.createVM(vmConfig)

      if (!result.success) {
        throw new Error(`Failed to create VM: ${result.vmId}`)
      }

      this.debug.debug(`VM created successfully: ${result.vmId}`)
      this.debug.debug(`  - Display port: ${result.displayPort}`)
      this.debug.debug(`  - Disk paths: ${result.diskPaths.join(', ')}`)
      this.debug.debug(`  - TAP device: ${result.tapDevice}`)
      this.debug.debug(`  - PID: ${result.pid}`)

      // Update machine configuration with runtime values
      await this.prisma.machineConfiguration.update({
        where: { machineId: machine.id },
        data: {
          graphicProtocol: vmConfig.displayType,
          graphicPort: result.displayPort,
          graphicPassword: vmConfig.displayPassword ?? null,
          graphicHost: vmConfig.displayAddr ?? '0.0.0.0',
          qmpSocketPath: result.qmpSocketPath,
          qemuPid: result.pid,
          tapDeviceName: result.tapDevice,
          assignedGpuBus: effectiveVfioPciBus,
          gpuMode: effectiveGpuMode,
          gpuRenderNode: allocatedRenderNode,
          gpuVramMinMb: persistedGpuVramMinMb,
          gpuVramMaxMb: persistedGpuVramMaxMb,
          diskPaths: result.diskPaths,
          bridge: vmConfig.bridge,
          agentSocketPath: vmConfig.agentSocketPath ?? vmConfig.infiniServiceSocketPath,
          // Anchor the install clock at first boot so the stuck-install detector
          // can fail a hung unattended install past getInstallationTimeout(os).
          installStartedAt: new Date()
        }
      })

      if (vmConfig.displayType === 'infinigpu' || hypervisor === 'hyperion') {
        await notifyHostDaemonAttach(
          machine.id,
          result.displayPort,
          vmConfig.gpuRenderNode ?? null,
          result.qmpSocketPath
        )
      }

      if (this.windowsBootPromptAckNeeded && result.qmpSocketPath && hypervisor === 'hyperion') {
        this.debug.info(`[win-boot-ack] Scheduling PS/2 Enter ack on ${result.qmpSocketPath} for untouched Windows ISO on cdrom0`)
        scheduleWindowsBootPromptAck(result.qmpSocketPath, machine.id, this.debug)
      }

      currentPhase = 'ready'
      await appendInstallLog({
        machineId: machine.id,
        phase: 'ready',
        level: 'info',
        source: 'host',
        message: `VM "${machine.name}" started (PID=${result.pid ?? 'n/a'}, TAP=${result.tapDevice ?? 'n/a'}, display=${vmConfig.displayType}:${result.displayPort}) — waiting for guest OS installation and InfiniService handshake`
      })

      // Machine.status will transition 'off' → 'starting' → 'running' via
      // QMP events handled by infinization. The orthogonal setupComplete
      // flag is set by VirtioSocketWatcherService when infiniservice
      // connects for the first time (signaling that OS install and the
      // initial agent handshake are done).
      this.debug.info(`VM ${machine.name} started - waiting for infiniservice connection`)

      return true
    } catch (error: any) {
      const errorMsg = error?.message ?? String(error)
      this.debug.error(`Error creating machine: ${errorMsg}`)
      this.debug.error(error?.stack)

      const isQemuError =
        currentPhase === 'qemu_start' ||
        /qemu|qmp|hyperion|exited during startup|vfio|kvm|spice|egl/i.test(errorMsg)

      await appendInstallLog({
        machineId: machine.id,
        phase: currentPhase,
        level: 'error',
        source: isQemuError ? 'qemu' : 'host',
        message: errorMsg
      })

      // Rollback
      await this.rollback(machine, expectedDiskPath)

      throw new Error(`Error creating machine: ${errorMsg}`)
    }
  }

  // ===========================================================================
  // Private Helper Methods
  // ===========================================================================

  private validatePreconditions (machine: Machine): void {
    if (!machine.departmentId) {
      throw new Error(`Machine ${machine.id} has no department assigned`)
    }
  }

  /**
   * Pre-flight check for GPU passthrough. QEMU's `-device vfio-pci,host=...`
   * fails with a cryptic "Could not open /dev/vfio/N" if the device isn't bound
   * to vfio-pci. Catch that here with an actionable message instead.
   *
   * Verifies:
   *  - IOMMU is enabled (the device has an iommu_group symlink)
   *  - The host kernel exposes /dev/vfio/<group>
   *  - The device's current driver is vfio-pci (not nvidia, amdgpu, etc.)
   */
  private validateGpuPassthrough (pciBus: string | null): void {
    if (!pciBus) return

    // Normalize to the sysfs form: lower-case, with 0000: domain prefix.
    const addr = pciBus.toLowerCase().includes(':')
      ? pciBus.toLowerCase()
      : `0000:${pciBus.toLowerCase()}`
    const sysDevice = `/sys/bus/pci/devices/${addr}`

    if (!fs.existsSync(sysDevice)) {
      throw new Error(
        `GPU ${pciBus} not found on host (no ${sysDevice}). ` +
        'The PCI address may be stale; refresh the GPU list and pick again.'
      )
    }

    // iommu_group is a symlink → /sys/kernel/iommu_groups/<N>
    const iommuLink = path.join(sysDevice, 'iommu_group')
    if (!fs.existsSync(iommuLink)) {
      throw new Error(
        `IOMMU is not enabled for GPU ${pciBus}. ` +
        'Enable VT-d/AMD-Vi in BIOS and add intel_iommu=on (or amd_iommu=on) to the kernel cmdline.'
      )
    }
    const groupId = path.basename(fs.readlinkSync(iommuLink))
    const vfioGroupNode = `/dev/vfio/${groupId}`
    if (!fs.existsSync(vfioGroupNode)) {
      throw new Error(
        `GPU ${pciBus} is in IOMMU group ${groupId} but ${vfioGroupNode} doesn't exist. ` +
        'Bind the device (and every other device in the same IOMMU group) to vfio-pci before retrying.'
      )
    }

    // Confirm the device itself is bound to vfio-pci (not nvidia/amdgpu/etc).
    const driverLink = path.join(sysDevice, 'driver')
    let currentDriver: string | null = null
    if (fs.existsSync(driverLink)) {
      currentDriver = path.basename(fs.readlinkSync(driverLink))
    }
    if (currentDriver !== 'vfio-pci') {
      throw new Error(
        `GPU ${pciBus} is bound to "${currentDriver ?? 'no driver'}", not vfio-pci. ` +
        'Unbind the host driver and bind to vfio-pci, or pick "No GPU" in the create wizard.'
      )
    }
  }

  private async fetchMachineTemplate (machine: Machine): Promise<TemplateWithGoldenImage | null> {
    if (!machine.templateId) {
      return null
    }
    const template = await this.prisma.machineTemplate.findUnique({
      where: { id: machine.templateId },
      include: { goldenImage: true }
    })
    if (!template) {
      throw new Error(`Template not found for machine ${machine.name}`)
    }
    return template
  }

  /**
   * Resolve the golden image a new VM should be a linked clone of.
   *
   * Precedence: an explicit `overrideId` (pool provisioning passes the pool's
   * goldenImageId) wins over the blueprint template's own goldenImageId. This
   * is what lets a pool whose golden image was chosen on the pool — not baked
   * into the blueprint — still take the linked-clone fast path instead of
   * running a full unattended install per desktop. Returns null when neither
   * source names a golden image (→ normal ISO-install VM).
   */
  private async resolveGoldenImage (
    template: TemplateWithGoldenImage | null,
    overrideId: string | null
  ): Promise<GoldenImage | null> {
    const effectiveId = overrideId ?? template?.goldenImageId ?? null
    if (!effectiveId) return null
    // Reuse the relation already loaded with the template when it matches.
    if (template?.goldenImage && template.goldenImage.id === effectiveId) {
      return template.goldenImage
    }
    const image = await this.prisma.goldenImage.findUnique({ where: { id: effectiveId } })
    if (!image) {
      throw new Error(`Golden image ${effectiveId} not found`)
    }
    return image
  }

  private async fetchMachineConfiguration (machine: Machine): Promise<MachineConfiguration> {
    const configuration = await this.prisma.machineConfiguration.findUnique({
      where: { machineId: machine.id }
    })
    if (!configuration) {
      throw new Error(`Configuration not found for machine ${machine.name}`)
    }
    return configuration
  }

  private async fetchMachineApplications (machine: Machine): Promise<any[]> {
    const applications = await this.prisma.machineApplication.findMany({
      where: { machineId: machine.id },
      include: { application: true }
    })
    return applications.map((ma) => ma.application)
  }

  private async fetchMachineScripts (machine: Machine): Promise<any[]> {
    const scriptExecutions = await this.prisma.scriptExecution.findMany({
      where: {
        machineId: machine.id,
        executionType: 'FIRST_BOOT',
        status: 'PENDING'
      },
      include: { script: true }
    })

    return scriptExecutions.map(execution => ({
      script: execution.script,
      inputValues: execution.inputValues,
      executionId: execution.id
    }))
  }

  /**
   * Builds the VMCreateConfig for infinization.
   *
   * For unattended installation, this method:
   * 1. Creates the appropriate unattended manager
   * 2. Generates a customized ISO with autoinstall config
   * 3. Uses the generated ISO as the boot source
   */
  private async buildVMConfig (
    machine: Machine,
    template: TemplateWithGoldenImage | null,
    goldenImage: GoldenImage | null,
    configuration: MachineConfiguration,
    username: string,
    password: string,
    productKey: string | undefined,
    applications: any[],
    scripts: any[],
    pciBus: string | null,
    locale: string,
    keyboard: string,
    timezone: string,
    gpuMode: 'none' | 'vfio' | 'shared' = 'none',
    gpuRenderNode: string | null = null,
    gpuVramMinMb: number | null = null,
    gpuVramMaxMb: number | null = null,
    gpuDriverMode?: 'legacy' | 'helios-wddm'
  ): Promise<VMCreateConfig> {
    // Get hardware specs (template takes precedence)
    const ramGB = template ? template.ram : machine.ramGB
    const cpuCores = template ? template.cores : machine.cpuCores
    const diskSizeGB = template ? template.storage : machine.diskSizeGB
    // Blueprint-level OS wins when set — blueprints created from the
    // new UI have osType required. For back-compat, legacy blueprints
    // without osType fall through to the per-VM value.
    const effectiveOs = template?.osType ?? machine.os

    // Linked-clone fast path: when an effective golden image is resolved
    // (from the pool or the template — see resolveGoldenImage), new VMs are
    // thin clones backed by that image. Skip the unattended-install ISO
    // pipeline entirely — the OS is already inside the base disk.
    const useLinkedClone = Boolean(goldenImage)

    // A golden image with no sealed disk on record can't back a clone. Fail
    // loud here instead of silently producing an empty backing chain (which
    // qemu would reject late, or worse boot a blank disk).
    if (useLinkedClone && !goldenImage!.baseDiskPath) {
      throw new Error(
        `Golden image ${goldenImage!.id} has no baseDiskPath — cannot create a linked clone. ` +
        'The image may still be building or failed to seal.'
      )
    }

    // Get network bridge from the department. Each department has its own
    // isolated bridge with DHCP and NAT. ensureDepartmentBridgeReady() does NOT
    // just read the persisted name — it verifies the kernel bridge EXISTS (and
    // self-heals a missing-but-configured one), so a VM never attaches its TAP
    // and dies late with `ip link set ... master <bridge> ... Device does not
    // exist`. A department with no configured network throws a clear, actionable
    // error here (before any disk/QEMU is created).
    // validatePreconditions() already ensures machine.departmentId is valid.
    const bridge = await this.departmentNetworkService.ensureDepartmentBridgeReady(machine.departmentId!)
    this.debug.info(`Using bridge '${bridge}' (dept: ${machine.departmentId})`)

    // Find available SPICE port
    const displayPort = await this.findAvailablePort(5900)
    await appendInstallLog({
      machineId: machine.id,
      phase: 'network_setup',
      level: 'info',
      source: 'host',
      message: `Department network bridge "${bridge}" ready (displayPort=${displayPort})`
    })

    // Derive disk format from golden image backing path when cloning; otherwise leave
    // undefined so VMLifecycle.defaultDiskFormatForHypervisor() picks 'hdi' for Hyperion
    // and 'qcow2' for QEMU.
    const baseDiskLower = goldenImage?.baseDiskPath?.toLowerCase() ?? ''
    const diskFormat: 'hdi' | 'qcow2' | 'raw' | undefined = baseDiskLower
      ? (baseDiskLower.endsWith('.hdi') ? 'hdi' : (baseDiskLower.endsWith('.raw') ? 'raw' : 'qcow2'))
      : undefined
    const effectiveLogFormat = diskFormat ?? (getHypervisorKind() === 'hyperion' ? 'hdi' : 'qcow2')

    // Build disk configuration. Both QEMU and Hyperion natively support thin
    // images and backing-file linked clones (as well as existing raw disks).
    const disks: DiskConfig[] = [
      {
        sizeGB: diskSizeGB,
        ...(diskFormat ? { format: diskFormat } : {}),
        discard: true,
        backingFile: goldenImage?.baseDiskPath
      }
    ]
    await appendInstallLog({
      machineId: machine.id,
      phase: 'disk_creation',
      level: 'info',
      source: 'host',
      message: useLinkedClone
        ? `Configuring ${effectiveLogFormat} clone disk backed by ${goldenImage!.baseDiskPath}`
        : `Configuring ${diskSizeGB}GB ${effectiveLogFormat} virtual disk`
    })

    const isWindowsOs = effectiveOs.toLowerCase().includes('windows')
    const wddmEnv = process.env.INFINIBAY_HELIOS_WDDM?.trim().toLowerCase()
    const isWddmDisabledByEnv = wddmEnv === '0' || wddmEnv === 'false' || wddmEnv === 'legacy'
    const isWddmForcedByEnv = wddmEnv === '1' || wddmEnv === 'true'
    const effectiveGpuDriverMode: 'legacy' | 'helios-wddm' = getHypervisorKind() === 'hyperion'
      ? (gpuDriverMode ?? (isWindowsOs && !isWddmDisabledByEnv && (gpuMode === 'shared' || isWddmForcedByEnv) ? 'helios-wddm' : 'legacy'))
      : 'legacy'

    // ISO + unattended pipeline — skipped when linked-clone fast path is
    // active (the OS is already inside the base disk).
    let isoPath: string | undefined
    const extraCdroms: string[] = []
    let virtioDriversIso: string | undefined

    if (useLinkedClone) {
      this.debug.info(
        `Linked-clone fast path: backing=${goldenImage!.baseDiskPath} (golden image ${goldenImage!.id})`
      )
      await appendInstallLog({
        machineId: machine.id,
        phase: 'iso_generation',
        level: 'info',
        source: 'host',
        message: `Linked-clone fast path active (golden image ${goldenImage!.id}); skipping unattended ISO generation`
      })
    } else {
      // Get base ISO path for OS installation
      const baseIsoPath = await this.getOSIsoPath(effectiveOs)

      // Generate unattended installation ISO using legacy managers
      isoPath = baseIsoPath
      const unattendedManager = await this.createUnattendedManager(
        machine,
        username,
        password,
        productKey,
        applications,
        scripts,
        locale,
        keyboard,
        timezone,
        effectiveOs,
        effectiveGpuDriverMode
      )

      // Close the silent media-less-VM path: if we built an unattended installer
      // (the OS has an install mechanism) but found NO base ISO, FAIL loudly instead
      // of creating a VM with an empty CD that boots to nothing, never handshakes
      // infiniservice, and shows 'installing' forever. Mirrors the loud
      // generation-failure path below.
      if (unattendedManager && !baseIsoPath) {
        const isoDir = process.env.INFINIBAY_ISO_DIR ?? path.join(process.env.INFINIBAY_BASE_DIR ?? '/opt/infinibay', 'iso')
        throw new Error(
          `No base install ISO found for '${effectiveOs}' in ${isoDir}. ` +
          'Upload an ISO for this OS via the ISO manager before creating the VM.'
        )
      }

      if (unattendedManager && baseIsoPath) {
        this.debug.debug(`Generating unattended ISO for ${effectiveOs}`)
        await appendInstallLog({
          machineId: machine.id,
          phase: 'iso_generation',
          level: 'info',
          source: 'host',
          message: `Generating unattended installation ISO for ${effectiveOs} from ${path.basename(baseIsoPath)}`
        })
        unattendedManager.isoPath = baseIsoPath
        try {
          const generatedIso = await unattendedManager.generateNewImage()
          const cdromLayout = resolveUnattendedCdromLayout(
            baseIsoPath,
            generatedIso,
            unattendedManager.secondarySeedMode,
            unattendedManager.baseIsoFirst
          )
          isoPath = cdromLayout.isoPath
          extraCdroms.push(...cdromLayout.extraCdroms)
          this.windowsBootPromptAckNeeded = cdromLayout.windowsBootPromptAckNeeded
          this.debug.debug(`Generated unattended ISO: ${generatedIso} (secondarySeedMode=${unattendedManager.secondarySeedMode}, baseIsoFirst=${unattendedManager.baseIsoFirst})`)
          await appendInstallLog({
            machineId: machine.id,
            phase: 'iso_generation',
            level: 'info',
            source: 'host',
            message: unattendedManager.secondarySeedMode
              ? `Unattended seed ISO generated: ${path.basename(generatedIso)} (base ISO ${path.basename(baseIsoPath)} mounted read-only)`
              : `Unattended ISO generated: ${path.basename(generatedIso)}`
          })
          // Only a freshly-generated temp ISO (distinct from the base) should be
          // deleted on rollback; the base ISO is shared and must be preserved.
          if (generatedIso && generatedIso !== baseIsoPath) {
            this.generatedIsoPath = generatedIso
          }
        } catch (error: any) {
          const reason = error?.message ?? String(error)
          // A base-ISO fallback boots the INTERACTIVE installer and can NEVER
          // complete infinibay's unattended setup (no infiniservice handshake →
          // setupComplete never fires). Silently swallowing this created a doomed
          // VM the UI showed as "installing" forever. FAIL the create loudly so the
          // VM is marked 'error' with an actionable reason (surfaced in the UI).
          // Operators who deliberately want a manual (interactive) install from the
          // base ISO can opt in with INFINIBAY_ALLOW_UNATTENDED_FALLBACK=1.
          if (process.env.INFINIBAY_ALLOW_UNATTENDED_FALLBACK === '1') {
            this.debug.warn(`Unattended ISO generation failed (${reason}); INFINIBAY_ALLOW_UNATTENDED_FALLBACK=1 → booting the base ISO for a MANUAL install`)
            await appendInstallLog({
              machineId: machine.id,
              phase: 'iso_generation',
              level: 'warn',
              source: 'host',
              message: `Unattended ISO generation failed (${reason}); falling back to base ISO for manual install`
            })
            isoPath = baseIsoPath
          } else {
            throw new Error(
              `Unattended install ISO generation failed for ${effectiveOs}: ${reason}. ` +
              'The VM would otherwise boot the interactive installer and never finish setup. ' +
              "Fix the cause (commonly a missing dependency — ensure 'p7zip-full' (7z) and 'xorriso' are installed) " +
              'or set INFINIBAY_ALLOW_UNATTENDED_FALLBACK=1 to boot the base ISO for a manual install.'
            )
          }
        }
      }

      // Determine if Windows (for VirtIO drivers ISO — Linux ships VirtIO in-kernel).
      // Auto-download stable virtio-win.iso if missing so Windows Setup always sees VirtIO disks.
      const isWindows = effectiveOs.toLowerCase().includes('windows')
      virtioDriversIso = isWindows ? await this.ensureVirtioDriversIsoPath(machine.id) : undefined
    }

    // Build base directories
    const socketDir = getCoreSocketDir('/opt/infinibay/sockets')

    // Per-VM display secret. infinization delivers this to QEMU over QMP
    // `set_password` (never on the cmdline), so it authenticates the SPICE
    // console regardless of QEMU version. It is the single source of truth for
    // the console ticket: it is persisted as graphicPassword (see :157) and the
    // console-connect resolver presents it to the proxy. Without it, the
    // library's fail-closed guard throws INVALID_CONFIG when displayAddr is
    // non-loopback (and would otherwise ship an unauthenticated console).
    const displayPassword = this.generatePassword()

    // Build the VMCreateConfig
    const config: VMCreateConfig = {
      vmId: machine.id,
      name: machine.name,
      internalName: machine.internalName,
      os: effectiveOs,
      cpuCores,
      ramGB,
      disks,
      bridge,
      // Hyperion does not speak SPICE — it always streams via InfiniGPU (HFB0 SHM + HyperionCtl).
      displayType: (process.env.INFINIBAY_HYPERVISOR === 'hyperion' || (gpuMode === 'shared' && gpuRenderNode))
        ? 'infinigpu'
        : 'spice',
      displayPort,
      // Delivered to QEMU over QMP set_password by infinization (never on the
      // cmdline); supplied so the console is authenticated.
      displayPassword,
      // Default to loopback — pairing a routable bind (APP_HOST) with the
      // generated displayPassword above is the only safe way to expose the
      // console off-host; otherwise keep QEMU's SPICE port on 127.0.0.1.
      displayAddr: process.env.APP_HOST ?? '127.0.0.1',

      // Drop QEMU's privileges to an unprivileged account (-runas) so a guest
      // escape lands as that uid rather than root. Opt-in via env: left
      // undefined when unset, preserving current behavior (and avoiding a
      // launch failure if the account doesn't exist on this install).
      runAsUser: process.env.INFINIZATION_QEMU_USER,

      // The QEMU seccomp sandbox stays ON by default (defense-in-depth). It can
      // be opted out ONLY for environments where the host kernel/seccomp policy
      // is incompatible with it — e.g. some nested/rootless-container CI runners
      // where a sandboxed device-init syscall is killed with SIGSYS. Production
      // (bare metal / privileged hypervisor nodes) must leave this unset.
      disableSandbox: isCoreSandboxDisabled() ? true : undefined,

      // Optional hardware configuration
      gpuMode,
      ...(gpuDriverMode !== undefined || effectiveGpuDriverMode === 'helios-wddm'
        ? { gpuDriverMode: effectiveGpuDriverMode }
        : {}),
      gpuRenderNode: gpuRenderNode ?? undefined,
      gpuVramMinMb: gpuVramMinMb ?? undefined,
      gpuVramMaxMb: gpuVramMaxMb ?? undefined,
      gpuPciAddress: pciBus ?? undefined,

      // Force single-queue networking until TapDeviceManager supports multi-queue
      // Multi-queue requires TAP created with IFF_MULTI_QUEUE flag
      networkQueues: 1,

      // UEFI for modern OS
      uefiFirmware: this.getUefiFirmwarePath(effectiveOs),

      // ISO for installation (either base ISO or generated unattended ISO / secondary seed ISO)
      isoPath,

      // Additional read-only CD-ROMs (e.g. untouched base OS ISO when isoPath is a secondary seed ISO)
      ...(extraCdroms.length > 0 ? { extraCdroms } : {}),

      // VirtIO drivers for Windows
      virtioDriversIso: virtioDriversIso && fs.existsSync(virtioDriversIso)
        ? virtioDriversIso
        : undefined,

      // Advanced devices
      enableAudio: true,
      enableUsbTablet: true,

      // TPM for Windows 11
      tpmSocketPath: effectiveOs.toLowerCase().includes('windows11')
        ? path.join(socketDir, `${machine.internalName}-tpm.sock`)
        : undefined,

      // Guest agent and Infinibay Agent channels
      guestAgentSocketPath: path.join(socketDir, `${machine.internalName}-ga.sock`),
      agentSocketPath: path.join(socketDir, `${machine.id}.socket`),

      // UUID for QEMU - must match internalName for consistent socket/PID paths
      uuid: machine.internalName
    }

    // Attach the department's shared drive (virtio-9p) and allocate a deterministic IPAM localIP
    // on initial creation boot too, not just on subsequent startMachine() calls.
    let ipAllocation = null
    if (machine.departmentId) {
      try {
        ipAllocation = await allocateIpForMachine(this.prisma, machine.departmentId, machine.id)
      } catch (err: any) {
        this.debug.warn(`Could not allocate department IP for ${machine.id}: ${err?.message}`)
      }
      const dept = await this.prisma.department.findUnique({
        where: { id: machine.departmentId },
        select: { id: true, sharedStorageEnabled: true, sharedStoragePath: true }
      })
      if (dept?.sharedStorageEnabled) {
        const baseDir = process.env.INFINIBAY_SHARED_STORAGE_DIR || '/opt/infinibay/shared'
        const sharePath =
          dept.sharedStoragePath && dept.sharedStoragePath.startsWith(baseDir)
            ? dept.sharedStoragePath
            : `${baseDir}/${dept.id}`
        try {
          fs.mkdirSync(sharePath, { recursive: true })
          config.sharedFolder = {
            hostPath: sharePath,
            mountTag: `infinibay-shared-${dept.id.slice(0, 8)}`
          }
        } catch (err: any) {
          this.debug.warn(`Could not prepare shared storage directory ${sharePath}: ${err?.message}`)
        }
      }
    }

    // Wire Hyperion inline L2/L3 anti-spoofing, embedded DHCP, conntrack & anti-DoS defaults
    const secBundle = buildHyperionNetworkSecurityConfig(ipAllocation)
    if (secBundle) {
      config.networkIpConfig = secBundle.networkIpConfig
      config.networkFirewall = secBundle.networkFirewall
      config.networkRateLimits = secBundle.networkRateLimits
    }

    return config
  }

  /**
   * Creates an unattended manager and generates the installation ISO.
   * Uses the legacy unattended managers for ISO generation.
   */
  private async createUnattendedManager (
    machine: Machine,
    username: string,
    password: string,
    productKey: string | undefined,
    applications: any[],
    scripts: any[],
    locale: string,
    keyboard: string,
    timezone: string,
    effectiveOs: string,
    gpuDriverMode: 'legacy' | 'helios-wddm' = 'legacy'
  ): Promise<UnattendedManagerBase | null> {
    // Validate the username once, here, against BOTH syntax safety and OS-specific
    // reserved accounts (Windows SAM/OOBE/DOS devices, Ubuntu Subiquity/base-passwd,
    // Fedora Anaconda/setup) before constructing any manager. A reserved or bad
    // value must fail the create cleanly rather than produce a broken or injected
    // unattended install.
    const safeUsername = assertValidAutoinstallUsername(username, effectiveOs)

    // Select by install MECHANISM via the OS catalog, not a hardcoded distro name.
    // This resolves versioned strings ('ubuntu-22.04') and RHEL rebuilds, and keeps
    // the service distro-agnostic: a new distro/version is a catalog entry.
    const profile = resolveOsProfile(effectiveOs)
    if (!profile) {
      this.debug.warn(`No install profile for OS: ${effectiveOs}`)
      return null
    }

    switch (profile.mechanism) {
      case 'autounattend': {
        const version = profile.id === 'windows11' ? 11 : 10
        const manager = new UnattendedWindowsManager(version, safeUsername, password, productKey, applications, machine.id, scripts, true, timezone, gpuDriverMode)
        await manager.init() // async language detection (Windows only)
        return manager
      }
      case 'cloud-init':
        return new CloudInitInstaller(safeUsername, password, applications, machine.id, scripts, { osProfile: profile, locale, keyboard, timezone })
      case 'kickstart':
        return new KickstartInstaller(safeUsername, password, applications, machine.id, locale, keyboard, timezone, { osProfile: profile, scripts })
      default:
        this.debug.warn(`Unsupported install mechanism for OS: ${effectiveOs}`)
        return null
    }
  }

  private getUefiFirmwarePath (os: string): string | undefined {
    // Most modern OS need UEFI
    const needsUefi = os.toLowerCase().includes('windows') ||
                      os.toLowerCase().includes('ubuntu') ||
                      os.toLowerCase().includes('fedora')

    if (!needsUefi) return undefined

    // Common UEFI firmware paths (including 4M variants for modern systems)
    const firmwarePaths = [
      '/usr/share/OVMF/OVMF_CODE_4M.fd',
      '/usr/share/OVMF/OVMF_CODE.fd',
      '/usr/share/edk2/ovmf/OVMF_CODE_4M.fd',
      '/usr/share/edk2/ovmf/OVMF_CODE.fd',
      '/usr/share/qemu/OVMF_CODE.fd'
    ]

    for (const p of firmwarePaths) {
      if (fs.existsSync(p)) return p
    }

    return undefined
  }

  private getVirtioDriversIsoPath (): string | undefined {
    // Check environment variable first
    const envPath = process.env.VIRTIO_WIN_ISO
    if (envPath && fs.existsSync(envPath)) {
      return envPath
    }

    // Common paths for VirtIO drivers ISO
    const baseDir = process.env.INFINIBAY_BASE_DIR ?? '/opt/infinibay'
    const searchPaths = [
      path.join(baseDir, 'iso', 'permanent', 'virtio-win.iso'),
      path.join(baseDir, 'iso', 'virtio-win.iso'),
      '/usr/share/virtio-win/virtio-win.iso',
      '/var/lib/libvirt/images/virtio-win.iso'
    ]

    for (const p of searchPaths) {
      if (fs.existsSync(p)) {
        this.debug.debug(`Found VirtIO drivers ISO at: ${p}`)
        return p
      }
    }

    this.debug.warn('VirtIO drivers ISO not found in any standard location')
    return undefined
  }

  private async ensureVirtioDriversIsoPath (machineId?: string): Promise<string | undefined> {
    const existing = this.getVirtioDriversIsoPath()
    if (existing) return existing

    if (process.env.VIRTIO_WIN_AUTO_DOWNLOAD === 'false') {
      return undefined
    }

    const baseDir = process.env.INFINIBAY_BASE_DIR ?? '/opt/infinibay'
    const targetDir = path.join(baseDir, 'iso', 'permanent')
    const targetPath = path.join(targetDir, 'virtio-win.iso')
    const partPath = `${targetPath}.part`
    const url = process.env.VIRTIO_WIN_ISO_URL?.trim() || DEFAULT_VIRTIO_WIN_ISO_URL

    if (machineId) {
      await appendInstallLog({
        machineId,
        phase: 'iso_generation',
        level: 'info',
        source: 'host',
        message: 'VirtIO Windows drivers ISO not found locally — auto-downloading stable virtio-win.iso…'
      }).catch(() => {})
    }

    if (!pendingVirtioDownload) {
      pendingVirtioDownload = (async () => {
        try {
          fs.mkdirSync(targetDir, { recursive: true })
          const res = await fetch(url, { redirect: 'follow' })
          if (!res.ok || !res.body) {
            throw new Error(`HTTP ${res.status} downloading ${url}`)
          }
          const out = fs.createWriteStream(partPath)
          await pipeline(Readable.fromWeb(res.body as any), out)
          fs.renameSync(partPath, targetPath)
          this.debug.info(`Auto-downloaded VirtIO drivers ISO to ${targetPath}`)
          return targetPath
        } catch (err) {
          try { if (fs.existsSync(partPath)) fs.unlinkSync(partPath) } catch { /* ignore */ }
          this.debug.error(`Failed to auto-download VirtIO drivers ISO: ${err instanceof Error ? err.message : String(err)}`)
          return undefined
        } finally {
          pendingVirtioDownload = null
        }
      })()
    }

    const downloaded = await pendingVirtioDownload
    if (machineId) {
      await appendInstallLog({
        machineId,
        phase: 'iso_generation',
        level: downloaded ? 'info' : 'warn',
        source: 'host',
        message: downloaded
          ? `VirtIO Windows drivers ISO ready at ${downloaded}`
          : 'Could not auto-download virtio-win.iso — Windows Setup may not detect VirtIO disks'
      }).catch(() => {})
    }
    return downloaded
  }

  private async getOSIsoPath (os: string): Promise<string | undefined> {
    const baseDir = process.env.INFINIBAY_BASE_DIR ?? '/opt/infinibay'
    const isoDir = process.env.INFINIBAY_ISO_DIR ?? path.join(baseDir, 'iso')
    if (!fs.existsSync(isoDir)) return undefined

    // Drive patterns + canonical names from the ONE OS catalog (osProfiles), so
    // every family it supports (ubuntu/debian/fedora/rhel-rebuilds/windows) is
    // findable and stays in lock-step with createUnattendedManager. Falls back to a
    // bare token glob for an os the catalog doesn't model.
    const profile = resolveOsProfile(os)
    const osLower = os.toLowerCase()
    const patterns: RegExp[] = profile?.isoPatterns ?? [
      new RegExp(`${osLower.replace(/[^a-z0-9]+/gi, '.*')}.*\\.iso$`, 'i')
    ]
    // The ISO upload route ALWAYS writes the managed ISO as `${os}.iso`; the
    // installer families also key on `${family}.iso` / `${id}.iso`.
    const canonicalNames = new Set<string>([`${osLower}.iso`])
    if (profile) { canonicalNames.add(`${profile.id}.iso`); canonicalNames.add(`${profile.family}.iso`) }

    const files = fs.readdirSync(isoDir)

    // 1) CANONICAL FIRST (trusted). The uploaded/managed name is authoritative: if
    //    an operator deliberately stored a server image as ubuntu.iso, that's their
    //    choice — we do NOT second-guess the canonical name (which would turn a
    //    working install into a hard failure). This is what fixes the original bug
    //    where a leftover `ubuntu-24.04-live-server-amd64.iso` won the `ubuntu-*.iso`
    //    glob over the uploaded desktop `ubuntu.iso`.
    const canonical = files.find(f => canonicalNames.has(f.toLowerCase()))
    if (canonical) {
      this.debug.debug(`[ISO] selected canonical '${canonical}' for os='${os}'`)
      return path.join(isoDir, canonical)
    }

    // 2) No canonical name present — match the family glob(s).
    const candidates = files.filter(f => patterns.some(rx => rx.test(f)))
    if (candidates.length === 0) return undefined
    if (candidates.length === 1) {
      this.debug.debug(`[ISO] selected only match '${candidates[0]}' for os='${os}'`)
      return path.join(isoDir, candidates[0])
    }

    // 3) Multiple candidates — disambiguate DETERMINISTICALLY (the old code took the
    //    arbitrary first readdir match). For Ubuntu with a desired edition, classify
    //    each ISO's real edition from its metadata and prefer the match; UNKNOWN
    //    editions are kept (trusted), never dropped, so a classifier miss can't wipe
    //    out a valid candidate. Final tie-break: newest file, then name.
    const ranked = candidates.map(f => {
      const full = path.join(isoDir, f)
      const edition = (profile?.family === 'ubuntu') ? this.classifyUbuntuEdition(full) : 'unknown'
      let mtime = 0
      try { mtime = fs.statSync(full).mtimeMs } catch { /* ignore */ }
      return { f, full, edition, mtime }
    })
    const want = profile?.expectedEdition
    const preferred = want ? ranked.filter(c => c.edition === want) : []
    const pool = preferred.length > 0 ? preferred : ranked
    pool.sort((a, b) => (b.mtime - a.mtime) || a.f.localeCompare(b.f))
    const chosen = pool[0]
    const skipped = candidates.filter(f => f !== chosen.f)
    this.debug.info(`[ISO] selected '${chosen.f}' (edition=${chosen.edition}${want ? `, wanted=${want}` : ''}) for os='${os}'; skipped: ${skipped.join(', ') || 'none'}`)
    return chosen.full
  }

  /**
   * Best-effort Ubuntu edition ('desktop' | 'server' | 'unknown') from the ISO's
   * casper/install-sources.yaml `variant` field. Returns 'unknown' on any error
   * (missing 7z, non-casper ISO). Used ONLY to disambiguate among multiple
   * non-canonical candidates — never to reject a canonical/uploaded ISO.
   */
  private classifyUbuntuEdition (isoPath: string): 'desktop' | 'server' | 'unknown' {
    try {
      const yamlText = execFileSync('7z', ['x', '-so', isoPath, 'casper/install-sources.yaml'], {
        maxBuffer: 4 * 1024 * 1024,
        stdio: ['ignore', 'pipe', 'ignore']
      }).toString('utf8')
      const sources = parseInstallSources(yamlText)
      if (sources.some(s => s.variant === 'desktop')) return 'desktop'
      if (sources.some(s => s.variant === 'server')) return 'server'
      return 'unknown'
    } catch {
      return 'unknown'
    }
  }

  private async findAvailablePort (basePort: number): Promise<number> {
    try {
      portfinder.basePort = basePort
      return await portfinder.getPortPromise()
    } catch {
      // Fallback to random port in SPICE range
      return basePort + Math.floor(Math.random() * 100)
    }
  }

  private generatePassword (length: number = 16): string {
    const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'
    const randomBytes = crypto.randomBytes(length)
    let password = ''
    for (let i = 0; i < length; i++) {
      password += chars.charAt(randomBytes[i] % chars.length)
    }
    return password
  }

  private async updateMachineStatus (machineId: string, status: string): Promise<void> {
    await this.prisma.machine.update({
      where: { id: machineId },
      data: { status }
    })
    this.debug.debug(`Machine status updated to ${status}`)
  }

  private async rollback (machine: Machine, expectedDiskPath?: string): Promise<void> {
    this.debug.debug(`Rolling back machine ${machine.id}`)

    try {
      // Stop the VM if running — on the node that owns it.
      const executor = await this.dispatcher.executorFor(machine.id)
      const status = await executor.getVMStatus(machine.id)

      if (status.processAlive) {
        this.debug.debug('Stopping VM during rollback')
        await executor.stopVM(machine.id, { force: true })
      }
    } catch (error: any) {
      this.debug.warn(`Error during rollback stop: ${error.message}`)
    }

    // Update status to error
    try {
      await this.updateMachineStatus(machine.id, 'error')
    } catch {
      // Ignore status update errors during rollback
    }

    // Clean up disk files from the filesystem
    try {
      const config = await this.prisma.machineConfiguration.findUnique({
        where: { machineId: machine.id }
      })
      const diskPaths = (config?.diskPaths as string[] | null) ?? []
      // Also try the deterministic path infinization would have created, since on
      // a failure that path is never persisted to the DB (so it's not in diskPaths
      // above) yet the qcow2 may exist on disk — the actual orphan-leak fix.
      if (expectedDiskPath && !diskPaths.includes(expectedDiskPath)) {
        diskPaths.push(expectedDiskPath)
      }
      for (const diskPath of diskPaths) {
        const pathsToUnlink = diskPath.toLowerCase().endsWith('.hdi') ? [diskPath, `${diskPath}.data`] : [diskPath]
        for (const p of pathsToUnlink) {
          try {
            await fs.promises.unlink(p)
            this.debug.debug(`Rollback: deleted disk file ${p}`)
          } catch (err: any) {
            if (err.code !== 'ENOENT') {
              this.debug.warn(`Rollback: failed to delete disk file ${p}: ${err.message}`)
            }
          }
        }
      }
    } catch (err: any) {
      this.debug.warn(`Rollback: failed to clean up disk files: ${err.message}`)
    }

    // Clean up the unattended ISO generated for this VM (if any). We delete it by
    // the exact path captured in buildVMConfig — the old directory scan matched
    // `unattended_<id>_*.iso`, which never matched the random generated filenames.
    if (this.generatedIsoPath) {
      try {
        await fs.promises.unlink(this.generatedIsoPath)
        this.debug.debug(`Rollback: deleted temporary ISO ${this.generatedIsoPath}`)
      } catch (err: any) {
        if (err.code !== 'ENOENT') {
          this.debug.warn(`Rollback: failed to delete ISO file ${this.generatedIsoPath}: ${err.message}`)
        }
      }
    }

    this.debug.debug('Rollback completed')
  }

  /**
   * Gets available GPU information.
   */
  async getGraphicsInfo (): Promise<Array<any>> {
    try {
      const data = (await si.graphics()).controllers
      return data.filter((controller: any) =>
        ALLOWED_GPU_VENDORS.includes(controller.vendor)
      )
    } catch {
      return []
    }
  }
}
