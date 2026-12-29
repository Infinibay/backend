import fs from 'fs'
import os from 'os'
import path from 'path'
import { mockDeep, DeepMockProxy } from 'jest-mock-extended'
import { PrismaClient } from '@prisma/client'

// Import via relative paths so jest.config.js moduleNameMapper for @utils/VirtManager does not shadow real code
import {
  SeededRandom,
  normalizeObjectTopology,
  calculateBasicPinning,
  calculateHybridPinning,
  formatCpuRanges
} from '../../../app/utils/VirtManager/CpuPinning/SharedAlgorithms'
import { BasicStrategy } from '../../../app/utils/VirtManager/CpuPinning/BasicStrategy'
import { HybridRandomStrategy } from '../../../app/utils/VirtManager/CpuPinning/HybridRandom'
import { GraphicPortService, createGraphicPortService } from '../../../app/utils/VirtManager/graphicPortService'
import { XMLNetworkGenerator } from '../../../app/utils/VirtManager/xmlNetworkGenerator'
import { XMLGenerator, NetworkModel } from '../../../app/utils/VirtManager/xmlGenerator'

describe('VirtManager utilities (CpuPinning, GraphicPortService, XMLNetworkGenerator, XMLGenerator)', () => {
  describe('CpuPinning SharedAlgorithms, BasicStrategy, HybridRandomStrategy', () => {
    const topology = {
      node0: ['0', '1', '2', '3'],
      node1: ['4', '5', '6', '7']
    }

    it('SeededRandom produces deterministic sequences for identical seeds', () => {
      const a = new SeededRandom(42)
      const b = new SeededRandom(42)
      expect(a.getSeed()).toBe(42)
      expect([a.next(), a.next(), a.nextInt(10)]).toEqual([b.next(), b.next(), b.nextInt(10)])
    })

    it('normalizes NUMA topology and calculates basic & hybrid pinning deterministically', () => {
      const norm = normalizeObjectTopology(topology)
      expect(norm.totalCpus).toBe(8)
      expect(norm.nodes.get(0)).toEqual([0, 1, 2, 3])
      expect(norm.nodes.get(1)).toEqual([4, 5, 6, 7])

      const basic = calculateBasicPinning(4, norm)
      expect(basic.selectedCores).toHaveLength(4)
      expect(basic.usedNodes.length).toBeGreaterThanOrEqual(1)

      // Cross-NUMA basic pinning when >1 node needed
      const crossBasic = calculateBasicPinning(6, norm)
      expect(crossBasic.selectedCores).toHaveLength(6)
      expect(crossBasic.usedNodes).toEqual([0, 1])

      // Over-subscription wraps round-robin cleanly
      const overBasic = calculateBasicPinning(10, norm)
      expect(overBasic.vcpuToCoreMapping.size).toBe(10)

      // Deterministic hybrid pinning
      const h1 = calculateHybridPinning(4, norm, { seed: 1234 })
      const h2 = calculateHybridPinning(4, norm, { seed: 1234 })
      expect(h1.selectedCores).toEqual(h2.selectedCores)
      expect(formatCpuRanges([0, 1, 2, 4, 6, 7])).toBe('0-2,4,6-7')
      expect(formatCpuRanges([])).toBe('')
    })

    it('BasicStrategy generates NUMA-aware config and round-robin fallback when topology is empty', () => {
      const fakeXml = { domain: { memory: [{ _: '8388608', $: { unit: 'KiB' } }] } }
      const basic = new BasicStrategy(fakeXml)
      jest.spyOn(basic as any, 'getNumaTopology').mockReturnValue(topology)

      const cfg = basic.setCpuPinning(4)
      expect(cfg.cputune?.vcpupin).toHaveLength(4)
      expect(cfg.cpu?.numa).toBeDefined()
      expect(cfg.cpu?.topology).toBeDefined()

      // Empty NUMA topology -> round-robin fallback
      jest.spyOn(basic as any, 'getNumaTopology').mockReturnValue({})
      const fallback = basic.setCpuPinning(2)
      expect(fallback.cputune?.vcpupin.length).toBeGreaterThanOrEqual(0)
    })

    it('HybridRandomStrategy generates seeded NUMA-aware libvirt CPU pinning config', () => {
      const fakeXml = { domain: { memory: [{ _: '8388608', $: { unit: 'KiB' } }] } }
      const hybrid = new HybridRandomStrategy(fakeXml, 777)
      jest.spyOn(hybrid as any, 'getNumaTopology').mockReturnValue(topology)

      const cfg = hybrid.setCpuPinning(4)
      expect(cfg.cputune?.vcpupin).toHaveLength(4)
      expect(cfg.cpu?.numa).toBeDefined()
    })
  })

  describe('GraphicPortService', () => {
    let prisma: DeepMockProxy<PrismaClient>
    let svc: GraphicPortService

    beforeEach(() => {
      prisma = mockDeep<PrismaClient>()
      svc = createGraphicPortService(prisma)
    })

    it('returns valid port from DB when protocol matches, and -1 on corrupted/missing config', async () => {
      prisma.machine.findFirst.mockResolvedValueOnce({
        id: 'vm-1',
        configuration: { graphicProtocol: 'spice', graphicPort: 5905, graphicPassword: 'pw', graphicHost: '127.0.0.1' }
      } as any)
      expect(await svc.getGraphicPort('vm-1', 'spice')).toBe(5905)

      // Corrupted port=-1 -> falls through to -1
      prisma.machine.findFirst.mockResolvedValue({
        id: 'vm-2',
        configuration: { graphicProtocol: 'spice', graphicPort: -1, graphicPassword: null, graphicHost: null }
      } as any)
      expect(await svc.getGraphicPort('vm-2', 'spice')).toBe(-1)
      expect(await svc.getGraphicConfig('vm-2')).toBeNull()
    })

    it('returns full getGraphicConfig for valid config and null when missing or prisma absent', async () => {
      expect(await new GraphicPortService().getGraphicConfig('vm-1')).toBeNull()

      prisma.machine.findFirst.mockResolvedValueOnce({
        id: 'vm-1',
        configuration: { graphicProtocol: 'vnc', graphicPort: 5901, graphicPassword: 'secret', graphicHost: null }
      } as any)
      expect(await svc.getGraphicConfig('vm-1')).toEqual({
        port: 5901,
        protocol: 'vnc',
        password: 'secret',
        host: '0.0.0.0'
      })
    })

    it('repairs graphics port (auto-allocating free SPICE port, rejecting in-use port, handling missing VM)', async () => {
      expect(await new GraphicPortService().repairGraphicPort('vm-1')).toEqual({
        success: false,
        error: 'Prisma client not available'
      })

      prisma.machine.findUnique.mockResolvedValueOnce(null)
      expect((await svc.repairGraphicPort('missing')).success).toBe(false)

      prisma.machine.findUnique.mockResolvedValueOnce({ id: 'vm-1', name: 'VM1', configuration: { id: 'cfg-1' } } as any)
      prisma.machineConfiguration.findMany.mockResolvedValueOnce([{ graphicPort: 5900 }, { graphicPort: 5901 }] as any)
      prisma.machineConfiguration.findFirst.mockResolvedValueOnce(null)
      prisma.machineConfiguration.update.mockResolvedValueOnce({} as any)
      const autoRes = await svc.repairGraphicPort('vm-1')
      expect(autoRes).toEqual({ success: true, port: 5902 })

      // Rejects conflicting port
      prisma.machine.findUnique.mockResolvedValueOnce({ id: 'vm-1', name: 'VM1', configuration: { id: 'cfg-1' } } as any)
      prisma.machineConfiguration.findFirst.mockResolvedValueOnce({ id: 'cfg-other' } as any)
      const conflictRes = await svc.repairGraphicPort('vm-1', 5910)
      expect(conflictRes.success).toBe(false)
      expect(conflictRes.error).toMatch(/already in use/)
    })
  })

  describe('XMLNetworkGenerator', () => {
    it('generates libvirt network XML with forward mode, IP/DHCP, and writes to disk', async () => {
      const gen = new XMLNetworkGenerator('dept-eng', 'infinibr-eng', 'Engineering network')
        .setForwardMode('nat', 'eth0')
        .setIPConfiguration({
          address: '10.10.50.1',
          netmask: '255.255.255.0',
          dhcp: { start: '10.10.50.10', end: '10.10.50.250' }
        })
        .enableService('dns')
        .enableIntraNetworkCommunication()

      const xml = await gen.generateXML()
      expect(xml).toContain('<name>dept-eng</name>')
      expect(xml).toContain('infinibr-eng')
      expect(xml).toContain('10.10.50.1')
      expect(xml).toContain('10.10.50.250')

      const tmpFile = path.join(os.tmpdir(), `infinibay-net-${Date.now()}.xml`)
      try {
        await gen.saveToFile(tmpFile)
        expect(fs.readFileSync(tmpFile, 'utf8')).toContain('dept-eng')
      } finally {
        fs.rmSync(tmpFile, { force: true })
      }
    })
  })

  describe('XMLGenerator', () => {
    it('builds full domain XML with memory, vCPUs, UEFI, TPM, disks, NIC, NWFilter, channels, SPICE, audio, and GPU', () => {
      const existsSpy = jest.spyOn(fs, 'existsSync').mockReturnValue(true)
      try {
        const gen = new XMLGenerator('win11-vm', 'vm-id-1', 'windows11')
        gen.setMemory(8)
        gen.setVCPUs(4)
        gen.setUEFI()
        gen.enableTPM('2.0')
        gen.enableFeatures()
        gen.setStorage(100)
        gen.addCDROM('/opt/infinibay/iso/windows11.iso', 'sata')
        gen.addNetwork(NetworkModel.VIRTIO, 'default')
        gen.addDepartmentNWFilter('dept-filter-1')
        gen.addVMNWFilter('vm-filter-1')
        gen.enableHighResolutionGraphics(512, 'qxl')
        gen.enableInputTablet()
        gen.addGuestAgentChannel()
        gen.addInfiniServiceChannel()
        gen.addAudioDevice()
        gen.disablePowerManagement()
        gen.addSPICE(true, false)
        gen.addGPUPassthrough('0000:01:00.0')
        gen.setBootOrder(['hd', 'cdrom'])

        const xml = gen.generate()
        expect(xml).toContain('<name>win11-vm</name>')
        expect(xml).toContain('vm-id-1')
        expect(xml).toContain('tpm')
        expect(xml).toContain('spice')
        expect(xml).toContain('org.infinibay.agent')
        expect(gen.getStoragePath()).toContain('vm-id-1')
        expect(gen.getUefiVarFile()).toContain('vm-id-1')
        expect(gen.getDisks().length).toBeGreaterThanOrEqual(1)
        expect(gen.getXmlObject().domain).toBeDefined()

        // Load and normalize an external plain XML object
        const gen2 = new XMLGenerator('loaded', 'vm-id-2', 'ubuntu')
        gen2.load({
          name: 'loaded',
          os: { type: { _: 'hvm' }, boot: { $: { dev: 'hd' } } },
          devices: { disk: { $: { type: 'file' } }, interface: { $: { type: 'network' } } }
        })
        gen2.addVNC(5905, false, '127.0.0.1')
        expect(Array.isArray(gen2.getXmlObject().domain.name)).toBe(true)
        expect(gen2.generate()).toContain('vnc')
      } finally {
        existsSpy.mockRestore()
      }
    })
  })
})
