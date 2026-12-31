import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { execFileSync } from 'child_process'
import * as yaml from 'js-yaml'
import { parseStringPromise } from 'xml2js'

import { UnattendedWindowsManager } from '@services/unattendedWindowsManager'
import { CloudInitInstaller } from '@services/cloudInitInstaller'
import { KickstartInstaller } from '@services/kickstartInstaller'
import {
  buildFat16EfiImage,
  formatFat83Name
} from '@services/install/efiFatBuilder'
import {
  parseInstallSources,
  selectInstallSource
} from '@services/install/installSources'
import { resolveOsProfile } from '@services/install/osProfiles'
import { assertValidAutoinstallUsername } from '@services/install/usernameValidation'
import {
  clearInstallResetTracking,
  handleInstallReset
} from '@services/installMonitor/InstallResetTracker'
import {
  appendInstallLog,
  parseIncomingInstallPayload,
  shouldMarkSetupCompleteFromInstallLog
} from '@services/installLogs/InstallLogService'
import {
  buildWindowsBootAckRpcFrames,
  resolveUnattendedCdromLayout
} from '@services/CreateMachineServiceV2'
import { HyperionSpecBuilder } from '@infinibay/core'

const mockInstallLogCreate = jest.fn().mockResolvedValue({ id: 'log-1' })
const mockConfigUpdateMany = jest.fn().mockResolvedValue({ count: 1 })
jest.mock('@utils/database', () => ({
  __esModule: true,
  default: {
    machineInstallLog: {
      create: (...args: unknown[]) => mockInstallLogCreate(...args)
    },
    machineConfiguration: {
      updateMany: (...args: unknown[]) => mockConfigUpdateMany(...args)
    }
  }
}))

const mockDispatchEvent = jest.fn().mockResolvedValue(undefined)
jest.mock('@services/EventManager', () => ({
  getEventManager: () => ({
    dispatchEvent: (...args: unknown[]) => mockDispatchEvent(...args)
  })
}))

const mockStopVM = jest.fn().mockResolvedValue(undefined)
const mockEjectAllCdroms = jest.fn().mockResolvedValue(undefined)
jest.mock('@services/InfinizationService', () => ({
  getInfinization: jest.fn().mockResolvedValue({
    stopVM: (...args: unknown[]) => mockStopVM(...args)
  }),
  ejectAllCdroms: (...args: unknown[]) => mockEjectAllCdroms(...args)
}))

const hasTool = (bin: string): boolean => {
  try {
    execFileSync('which', [bin], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}

describe('Autoinstall Suite — Windows 11, Ubuntu, and Fedora (with Secondary Seed ISOs)', () => {
  const createdTempDirs: string[] = []
  const origEnv = { ...process.env }

  const makeTmpDir = (prefix: string): string => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
    createdTempDirs.push(dir)
    return dir
  }

  afterAll(() => {
    process.env = origEnv
    for (const dir of createdTempDirs) {
      try {
        fs.rmSync(dir, { recursive: true, force: true })
      } catch {
        // ignore cleanup races
      }
    }
  })

  beforeEach(() => {
    jest.clearAllMocks()
    delete process.env.INFINIBAY_DISABLE_SECONDARY_SEED_ISO
  })

  describe('OS Profiles & Shared Validation', () => {
    test('resolves canonical profiles for Windows 11, Windows 10, Ubuntu, and Fedora', () => {
      const win11 = resolveOsProfile('windows11')
      const win10 = resolveOsProfile('windows10')
      const ubuntu = resolveOsProfile('ubuntu')
      const fedora = resolveOsProfile('fedora')

      expect(win11?.mechanism).toBe('autounattend')
      expect(win11?.uefi).toBe(true)
      expect(win10?.mechanism).toBe('autounattend')
      expect(ubuntu?.mechanism).toBe('cloud-init')
      expect(ubuntu?.expectedEdition).toBe('desktop')
      expect(ubuntu?.cloudInitPreferredSource).toBe('ubuntu-desktop')
      expect(fedora?.mechanism).toBe('kickstart')
      expect(fedora?.uefi).toBe(true)
    })

    test('rejects reserved and injection-prone usernames across all OS targets', () => {
      expect(assertValidAutoinstallUsername('admin', 'windows11')).toBe('admin')
      expect(assertValidAutoinstallUsername('andres_dev', 'ubuntu')).toBe('andres_dev')
      expect(() => assertValidAutoinstallUsername('root', 'ubuntu')).toThrow()
      expect(() => assertValidAutoinstallUsername('bad;rm -rf /', 'fedora')).toThrow()
      expect(() => assertValidAutoinstallUsername('user"quote', 'windows11')).toThrow()
      expect(() => assertValidAutoinstallUsername('', 'ubuntu')).toThrow()
    })
  })

  describe('FAT16 EFI System Partition Builder (efiFatBuilder)', () => {
    test('formats valid 8.3 names and rejects non-8.3 names', () => {
      expect(formatFat83Name('BOOTX64.EFI')).toBe('BOOTX64 EFI')
      expect(formatFat83Name('grub.cfg')).toBe('GRUB    CFG')
      expect(formatFat83Name('EFI')).toBe('EFI        ')
      expect(() => formatFat83Name('very_long_filename.efi')).toThrow()
      expect(() => formatFat83Name('BOOT.conf')).toThrow()
    })

    test('produces an OVMF-valid FAT16 image with bit-exact nested EFI/BOOT files', () => {
      const payloadA = Buffer.from('MZ-FAKE-EFI-BINARY-PAYLOAD-0123456789'.repeat(100))
      const payloadB = Buffer.from('set timeout=0\nset default=0\n', 'utf8')
      const img = buildFat16EfiImage(
        [
          { path: 'EFI/BOOT/BOOTX64.EFI', data: payloadA },
          { path: 'EFI/BOOT/grub.cfg', data: payloadB }
        ],
        'CIDATA'
      )

      // FAT16 boot signature and filesystem type string
      expect(img.readUInt16LE(510)).toBe(0xAA55)
      expect(img.subarray(54, 62).toString('ascii')).toBe('FAT16   ')

      if (hasTool('7z')) {
        const tmp = makeTmpDir('infinibay-fat16-test-')
        const imgPath = path.join(tmp, 'efiboot.img')
        const outDir = path.join(tmp, 'out')
        fs.writeFileSync(imgPath, img)
        execFileSync('7z', ['x', '-y', `-o${outDir}`, imgPath], { stdio: 'ignore' })
        expect(fs.readFileSync(path.join(outDir, 'EFI', 'BOOT', 'BOOTX64.EFI')).equals(payloadA)).toBe(true)
        expect(fs.readFileSync(path.join(outDir, 'EFI', 'BOOT', 'GRUB.CFG')).equals(payloadB)).toBe(true)
      }
    })
  })

  describe('Windows 11 Unattended Installer (UnattendedWindowsManager)', () => {
    test('generates valid autounattend.xml with D/E/F VirtIO DriverPaths, Helios WDDM, safe InfiniService downloader, and completion hook', async () => {
      const mgr = new UnattendedWindowsManager(
        11,
        'admin',
        'TestPass123!',
        undefined,
        [
          {
            name: '7-Zip',
            installCommand: { windows: 'winget install --id 7zip.7zip --silent' },
            parameters: null
          }
        ],
        'vm-win11-test-0001',
        [{ name: 'smoke-script', content: 'Write-Output "hello"' }],
        true,
        'America/Argentina/Buenos_Aires',
        'helios-wddm'
      )
      mgr.secondarySeedMode = true

      const xml = await mgr.generateConfig()
      expect(xml).toContain('urn:schemas-microsoft-com:unattend')

      // Built-in XML validation must pass with zero errors
      const validation = await (mgr as unknown as {
        validateConfig: (s: string) => Promise<{ valid: boolean; errors: string[] }>
      }).validateConfig(xml)
      expect(validation.errors).toEqual([])
      expect(validation.valid).toBe(true)

      // Parse XML and verify required passes
      const parsed = await parseStringPromise(xml, { explicitArray: false })
      const settingsArr = Array.isArray(parsed.unattend.settings)
        ? parsed.unattend.settings
        : [parsed.unattend.settings]
      const passes = settingsArr.map((s: { $: { pass: string } }) => s.$.pass)
      expect(passes).toEqual(
        expect.arrayContaining(['windowsPE', 'offlineServicing', 'generalize', 'specialize', 'oobeSystem'])
      )

      // WinPE DriverPaths must scan D:, E:, and F: so virtio-win.iso works as cdrom1 OR cdrom2
      expect(xml).toContain('D:\\viostor\\w11\\amd64')
      expect(xml).toContain('E:\\viostor\\w11\\amd64')
      expect(xml).toContain('F:\\viostor\\w11\\amd64')

      // Secondary seed copy command must be present in specialize & FirstLogon
      expect(xml).toContain('INFINIBAY_SEED.tag')
      expect(xml).toContain('xcopy /E /I /Y %d:\\Setup C:\\Windows\\Setup')

      // Verify OOBE FirstLogonCommands have strictly unique ascending Order values
      const oobe = settingsArr.find((s: { $: { pass: string } }) => s.$.pass === 'oobeSystem')
      const oobeComponents = Array.isArray(oobe.component) ? oobe.component : [oobe.component]
      const shellSetup = oobeComponents.find(
        (c: { $: { name: string } }) => c.$.name === 'Microsoft-Windows-Shell-Setup'
      )
      expect(shellSetup).toBeDefined()
      expect(shellSetup.TimeZone).toBe('Argentina Standard Time')

      const rawCmds = shellSetup.FirstLogonCommands.SynchronousCommand
      const cmds = Array.isArray(rawCmds) ? rawCmds : [rawCmds]
      expect(cmds.length).toBeGreaterThanOrEqual(5)

      const orders = cmds.map((c: { Order: string }) => Number(c.Order))
      const uniqueOrders = new Set(orders)
      expect(uniqueOrders.size).toBe(orders.length)
      for (let i = 1; i < orders.length; i++) {
        expect(orders[i]).toBeGreaterThan(orders[i - 1])
      }

      const allDescriptions = cmds.map((c: { Description: string }) => String(c.Description)).join('\n')
      const allCmdLines = cmds.map((c: { CommandLine: string }) => String(c.CommandLine)).join('\n')
      expect(allDescriptions + '\n' + allCmdLines).toMatch(/InfiniService|infiniservice/i)
      expect(allDescriptions + '\n' + allCmdLines).toMatch(/Helios|helios/i)
      expect(allDescriptions + '\n' + allCmdLines).toMatch(/install_complete|complete/i)

      for (const c of cmds) {
        expect(String(c.CommandLine)).not.toContain('2>&1')
      }

      // Verify staged InfiniService downloader avoids PowerShell 5.1 Invoke-WebRequest deadlock
      const oemScripts = (mgr as unknown as { oemScripts: Map<string, string> }).oemScripts
      const dlScript = oemScripts.get('download-infiniservice-binary.ps1')
      expect(dlScript).toBeDefined()
      expect(dlScript).toContain('$ProgressPreference = "SilentlyContinue"')
      expect(dlScript).toContain('C:\\Windows\\Setup\\InfiniService\\infinibay-agent.exe')
      expect(dlScript).toContain('curl.exe')
      expect(dlScript).not.toContain('Invoke-WebRequest')
    })

    test('builds a small plain-data secondary Windows seed ISO without touching base windows11.iso', async () => {
      if (!hasTool('xorriso') || !hasTool('7z')) return

      const tmp = makeTmpDir('infinibay-win11-seed-')
      const fakeBaseIso = path.join(tmp, 'windows11.iso')
      fs.writeFileSync(fakeBaseIso, 'UNTOUCHED-BASE-ISO-SENTINEL')
      const agentDir = path.join(tmp, 'agent')
      fs.mkdirSync(path.join(agentDir, 'binaries', 'windows'), { recursive: true })
      fs.mkdirSync(path.join(agentDir, 'install'), { recursive: true })
      fs.writeFileSync(path.join(agentDir, 'binaries', 'windows', 'infinibay-agent.exe'), 'FAKE-AGENT-EXE')
      fs.writeFileSync(path.join(agentDir, 'install', 'install-windows.ps1'), 'Write-Output "ok"')

      process.env.INFINIBAY_BASE_DIR = tmp
      process.env.INFINIBAY_ISO_DIR = tmp
      process.env.INFINIBAY_ISO_TEMP_DIR = path.join(tmp, 'temp-isos')

      const mgr = new UnattendedWindowsManager(
        11,
        'admin',
        'TestPass123!',
        undefined,
        [],
        'vm-win11-seed-0003',
        [],
        true,
        'UTC',
        'helios-wddm'
      )
      mgr.isoPath = fakeBaseIso

      const seedIso = await mgr.generateNewImage()
      expect(mgr.secondarySeedMode).toBe(true)
      // Untouched windows11.iso must be cdrom0 (Boot0001) so cdboot.efi never hits EFI_NO_MAPPING
      expect(mgr.baseIsoFirst).toBe(true)
      expect(fs.existsSync(seedIso)).toBe(true)
      // Seed ISO is tiny (well under 32 MB) even without unpacking any multi-GB Windows ISO
      expect(fs.statSync(seedIso).size).toBeLessThan(32 * 1024 * 1024)

      const listing = execFileSync('7z', ['l', seedIso], { encoding: 'utf8' })
      expect(listing).toContain('INFINIBAY_SEED.tag')
      expect(listing).toContain('autounattend.xml')
      // Plain data ISO (no El Torito efiboot.img to collide with windows11.iso's CDROM(0x0))
      expect(listing).not.toContain('efiboot.img')
      expect(listing).toContain('infinibay-agent.exe')
      expect(listing).toContain('install-windows.ps1')

      // Verify HyperionCtl PS/2 Enter boot-prompt acknowledgement RPC frames
      const [pressRaw, releaseRaw] = buildWindowsBootAckRpcFrames(1)
      expect(pressRaw.endsWith('\n')).toBe(true)
      expect(releaseRaw.endsWith('\n')).toBe(true)
      const press = JSON.parse(pressRaw)
      const release = JSON.parse(releaseRaw)
      expect(press).toMatchObject({ op: 'vm.inject_input', kind: 'key', scancode: 28, pressed: true })
      expect(release).toMatchObject({ op: 'vm.inject_input', kind: 'key', scancode: 28, pressed: false })
    })
  })

  describe('Ubuntu Unattended Installer (CloudInitInstaller)', () => {
    test('parses both Ubuntu 24.04 (top-level array) and 26.04 ({ sources }) install-sources.yaml and picks full desktop', () => {
      const yaml24 = `
- id: ubuntu-desktop-minimal
  name:
    en: Ubuntu Desktop (minimized)
  variant: desktop
  default: true
  path: minimal.squashfs
  size: 2000000000
- id: ubuntu-desktop
  name:
    en: Ubuntu Desktop
  variant: desktop
  default: false
  path: minimal.standard.squashfs
  size: 4500000000
`
      const parsed24 = parseInstallSources(yaml24)
      expect(parsed24).toHaveLength(2)
      const chosen24 = selectInstallSource(parsed24, {
        preferredId: 'ubuntu-desktop',
        expectedEdition: 'desktop'
      })
      expect(chosen24?.id).toBe('ubuntu-desktop')
      expect(chosen24?.minimal).toBe(false)

      const yaml26 = `
version: 2
kernel: linux-generic
sources:
  - id: ubuntu-desktop-minimal
    name:
      en: Ubuntu Desktop Minimal
    variant: desktop
    default: true
    path: minimal.squashfs
    size: 2100000000
  - id: ubuntu-desktop-full
    name:
      en: Ubuntu Desktop
    variant: desktop
    default: false
    path: minimal.standard.squashfs
    size: 4800000000
`
      const parsed26 = parseInstallSources(yaml26)
      expect(parsed26).toHaveLength(2)
      const chosen26 = selectInstallSource(parsed26, {
        preferredId: 'ubuntu-desktop',
        expectedEdition: 'desktop'
      })
      expect(chosen26?.id).toBe('ubuntu-desktop-full')
      expect(chosen26?.minimal).toBe(false)
    })

    test('generates valid #cloud-config YAML with SHA-512 crypt password, late-commands, and webhook reporting', async () => {
      const profile = resolveOsProfile('ubuntu')
      const installer = new CloudInitInstaller(
        'ubuntuuser',
        'SecretPass123!',
        [],
        'vm-ubuntu-test-0001',
        [{ name: 'post-boot', content: 'echo ok' }],
        {
          osProfile: profile ?? undefined,
          locale: 'en_US.UTF-8',
          keyboard: 'us',
          timezone: 'America/Argentina/Buenos_Aires'
        }
      )

      const cfg = await installer.generateConfig()
      expect(cfg.startsWith('#cloud-config\n')).toBe(true)

      const parsed = yaml.load(cfg) as {
        autoinstall: {
          version: number
          updates?: string
          shutdown: string
          locale: string
          timezone: string
          keyboard: { layout: string }
          identity: { hostname: string; username: string; password: string }
          reporting?: { webhook?: { endpoint?: string } }
          'late-commands': string[]
        }
      }
      expect(parsed.autoinstall.version).toBe(1)
      // Subiquity rejects `updates: none` with "Malformed autoinstall in 'updates' section"
      expect([undefined, 'security', 'all']).toContain(parsed.autoinstall.updates)
      expect(parsed.autoinstall.shutdown).toBe('reboot')
      expect(parsed.autoinstall.locale).toBe('en_US.UTF-8')
      expect(parsed.autoinstall.keyboard.layout).toBe('us')
      expect(parsed.autoinstall.timezone).toBe('America/Argentina/Buenos_Aires')
      expect(parsed.autoinstall.identity.username).toBe('ubuntuuser')
      expect(parsed.autoinstall.identity.password).toMatch(/^\$6\$/)
      expect(parsed.autoinstall.identity.hostname).toMatch(/^ubuntu-[a-z0-9]+$/)
      expect(parsed.autoinstall.reporting?.webhook?.endpoint).toContain('vm-ubuntu-test-0001')

      const lateJoined = parsed.autoinstall['late-commands'].join('\n')
      expect(lateJoined).toMatch(/infinibay-agent|infiniservice/i)
      expect(lateJoined).toMatch(/helios/i)
    })

    test('builds a tiny UEFI-bootable CIDATA secondary seed ISO without repacking base ubuntu.iso', async () => {
      if (!hasTool('xorriso') || !hasTool('7z')) return

      const tmp = makeTmpDir('infinibay-ubuntu-seed-')
      const fakeIsoRoot = path.join(tmp, 'base-src')
      fs.mkdirSync(path.join(fakeIsoRoot, 'EFI', 'boot'), { recursive: true })
      fs.mkdirSync(path.join(fakeIsoRoot, 'casper'), { recursive: true })
      fs.writeFileSync(path.join(fakeIsoRoot, 'EFI', 'boot', 'grubx64.efi'), 'MZ-FAKE-UBUNTU-GRUBX64')
      fs.writeFileSync(path.join(fakeIsoRoot, 'casper', 'vmlinuz'), 'FAKE-VMLINUZ')
      fs.writeFileSync(path.join(fakeIsoRoot, 'casper', 'initrd'), 'FAKE-INITRD')
      fs.writeFileSync(
        path.join(fakeIsoRoot, 'casper', 'install-sources.yaml'),
        'version: 2\nsources:\n  - id: ubuntu-desktop-minimal\n    variant: desktop\n    default: true\n  - id: ubuntu-desktop\n    variant: desktop\n    default: false\n'
      )

      const fakeBaseIso = path.join(tmp, 'ubuntu.iso')
      execFileSync('xorriso', ['-as', 'mkisofs', '-J', '-R', '-V', 'Ubuntu 26.04.1 LTS amd64', '-o', fakeBaseIso, fakeIsoRoot], { stdio: 'ignore' })

      process.env.INFINIBAY_BASE_DIR = tmp
      process.env.INFINIBAY_ISO_DIR = tmp
      process.env.INFINIBAY_ISO_TEMP_DIR = path.join(tmp, 'temp-isos')

      const profile = resolveOsProfile('ubuntu')
      const installer = new CloudInitInstaller('ubuntuuser', 'SecretPass123!', [], 'vm-ubuntu-seed-2', [], {
        osProfile: profile ?? undefined
      })
      installer.isoPath = fakeBaseIso

      const seedIso = await installer.generateNewImage()
      expect(installer.secondarySeedMode).toBe(true)
      expect(fs.existsSync(seedIso)).toBe(true)

      const extractOut = path.join(tmp, 'extracted-seed')
      execFileSync('7z', ['x', '-y', `-o${extractOut}`, seedIso], { stdio: 'ignore' })
      expect(fs.existsSync(path.join(extractOut, 'user-data'))).toBe(true)
      expect(fs.existsSync(path.join(extractOut, 'meta-data'))).toBe(true)
      expect(fs.existsSync(path.join(extractOut, 'efiboot.img'))).toBe(true)

      const userData = fs.readFileSync(path.join(extractOut, 'user-data'), 'utf8')
      expect(userData).toContain('id: ubuntu-desktop')

      const grubCfg = fs.readFileSync(path.join(extractOut, 'boot', 'grub', 'grub.cfg'), 'utf8')
      expect(grubCfg).toContain('search --no-floppy --file --set=iso_root /casper/vmlinuz')
      expect(grubCfg).toContain('autoinstall ds=nocloud')
    })
  })

  describe('Fedora Unattended Installer (KickstartInstaller)', () => {
    test('rejects dangerous Kickstart passwords containing quotes or newlines', () => {
      expect(() => new KickstartInstaller('feduser', 'bad"pass', [], 'vm-fed-1')).toThrow(/Invalid password/)
      expect(() => new KickstartInstaller('feduser', 'bad\n%post', [], 'vm-fed-1')).toThrow(/Invalid password/)
    })

    test('generates valid ks.cfg with balanced %post/%end, safe defaults on bad locale/tz, InfiniService, and Helios', async () => {
      const profile = resolveOsProfile('fedora')
      const installer = new KickstartInstaller(
        'feduser',
        'FedoraPass123!',
        [],
        'vm-fedora-test-0001',
        'invalid;locale',
        'bad layout',
        'Bad\nTimezone',
        { osProfile: profile ?? undefined, scripts: [{ name: 'smoke', content: 'echo fedora' }] }
      )

      jest.spyOn(
        installer as unknown as { extractFedoraVersionFromISO: () => Promise<string> },
        'extractFedoraVersionFromISO'
      ).mockResolvedValue('43')

      const ks = await installer.generateConfig()
      expect(ks).toContain('lang en_US.UTF-8')
      expect(ks).toContain("keyboard --xlayouts='us'")
      expect(ks).toContain('timezone UTC')
      expect(ks).toContain('--name=feduser')
      expect(ks).toContain('"--password=FedoraPass123!"')
      expect(ks).toContain('reboot')
      expect(ks).toMatch(/infinibay-agent|infiniservice/i)
      expect(ks).toMatch(/helios/i)

      const openSections = (ks.match(/^%(?:packages|addon|pre|post)\b/gm) ?? []).length
      const closeSections = (ks.match(/^%end\b/gm) ?? []).length
      expect(openSections).toBeGreaterThan(0)
      expect(closeSections).toBe(openSections)
    })

    test('builds a tiny UEFI-bootable OEMDRV secondary seed ISO without repacking base fedora.iso', async () => {
      if (!hasTool('xorriso') || !hasTool('7z') || !hasTool('isoinfo')) return

      const tmp = makeTmpDir('infinibay-fedora-seed-')
      const fakeIsoRoot = path.join(tmp, 'base-src')
      fs.mkdirSync(path.join(fakeIsoRoot, 'EFI', 'BOOT'), { recursive: true })
      fs.mkdirSync(path.join(fakeIsoRoot, 'images', 'pxeboot'), { recursive: true })
      fs.writeFileSync(path.join(fakeIsoRoot, 'EFI', 'BOOT', 'grubx64.efi'), 'MZ-FAKE-FEDORA-GRUBX64')
      fs.writeFileSync(path.join(fakeIsoRoot, 'images', 'pxeboot', 'vmlinuz'), 'FAKE-FED-VMLINUZ')
      fs.writeFileSync(path.join(fakeIsoRoot, 'images', 'pxeboot', 'initrd.img'), 'FAKE-FED-INITRD')

      const fakeBaseIso = path.join(tmp, 'fedora.iso')
      execFileSync('xorriso', ['-as', 'mkisofs', '-J', '-R', '-V', 'Fedora-S-dvd-x86_64-45', '-o', fakeBaseIso, fakeIsoRoot], { stdio: 'ignore' })

      process.env.INFINIBAY_BASE_DIR = tmp
      process.env.INFINIBAY_ISO_DIR = tmp
      process.env.INFINIBAY_ISO_TEMP_DIR = path.join(tmp, 'temp-isos')

      const profile = resolveOsProfile('fedora')
      const installer = new KickstartInstaller('feduser', 'FedoraPass123!', [], 'vm-fedora-seed-2', 'en_US.UTF-8', 'us', 'UTC', {
        osProfile: profile ?? undefined
      })
      installer.isoPath = fakeBaseIso

      const seedIso = await installer.generateNewImage()
      expect(installer.secondarySeedMode).toBe(true)
      expect(fs.existsSync(seedIso)).toBe(true)

      const extractOut = path.join(tmp, 'extracted-seed')
      execFileSync('7z', ['x', '-y', `-o${extractOut}`, seedIso], { stdio: 'ignore' })
      expect(fs.existsSync(path.join(extractOut, 'ks.cfg'))).toBe(true)
      expect(fs.existsSync(path.join(extractOut, 'efiboot.img'))).toBe(true)

      const grubCfg = fs.readFileSync(path.join(extractOut, 'EFI', 'BOOT', 'grub.cfg'), 'utf8')
      expect(grubCfg).toContain('search --no-floppy --file --set=iso_root /images/pxeboot/vmlinuz')
      expect(grubCfg).toContain('inst.stage2=hd:LABEL=Fedora-S-dvd-x86_64-45')
      expect(grubCfg).toContain('inst.ks=hd:LABEL=OEMDRV:/ks.cfg')
    })

    test('builds Kickstart boot arguments for both Volume ID and CD-ROM fallback', () => {
      const installer = new KickstartInstaller('feduser', 'FedoraPass123!', [], 'vm-fedora-2')
      const fn = (installer as unknown as {
        buildKickstartBootArgs: (volId?: string) => string
      }).buildKickstartBootArgs.bind(installer)

      expect(fn('Fedora-S-dvd-x86_64-43')).toContain('inst.ks=hd:LABEL=Fedora-S-dvd-x86_64-43:/ks.cfg')
      expect(fn('Fedora-S-dvd-x86_64-43')).toContain('inst.stage2=hd:LABEL=Fedora-S-dvd-x86_64-43')
      expect(fn(undefined)).toBe('inst.ks=cdrom:/ks.cfg inst.stage2=cdrom')
    })
  })

  describe('InstallResetTracker — Multi-Reboot & Reset-Loop Protection', () => {
    test('ignores resets after setupComplete=true and stops VM on genuine reset storm', async () => {
      const vmId = 'vm-reset-test-1'
      clearInstallResetTracking(vmId)

      const mockPrisma = {
        machine: {
          findUnique: jest.fn(),
          update: jest.fn().mockResolvedValue({ id: vmId, status: 'error' })
        }
      }

      mockPrisma.machine.findUnique.mockResolvedValue({
        id: vmId,
        configuration: { setupComplete: true }
      })
      await handleInstallReset(mockPrisma as never, vmId)
      expect(mockStopVM).not.toHaveBeenCalled()

      mockPrisma.machine.findUnique.mockResolvedValue({
        id: vmId,
        configuration: { setupComplete: false }
      })

      let fakeNow = 1_700_000_000_000
      const nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => fakeNow)
      try {
        for (let i = 0; i < 4; i++) {
          fakeNow += 10_000
          await handleInstallReset(mockPrisma as never, vmId)
        }
        expect(mockStopVM).not.toHaveBeenCalled()

        // Duplicate reset within 3s debounce is ignored
        fakeNow += 1_000
        await handleInstallReset(mockPrisma as never, vmId)
        expect(mockStopVM).not.toHaveBeenCalled()

        // Genuine BSOD/boot loop reaching 8 distinct resets -> force-stop & mark 'error'
        for (let i = 0; i < 4; i++) {
          fakeNow += 10_000
          await handleInstallReset(mockPrisma as never, vmId)
        }
        expect(mockStopVM).toHaveBeenCalledWith(vmId, { graceful: false, force: true })
        expect(mockPrisma.machine.update).toHaveBeenCalledWith(
          expect.objectContaining({
            where: { id: vmId },
            data: expect.objectContaining({ status: 'error' })
          })
        )
      } finally {
        nowSpy.mockRestore()
        clearInstallResetTracking(vmId)
      }
    })
  })

  describe('Multi-CD-ROM Boot Ordering (CreateMachineServiceV2 & HyperionSpecBuilder)', () => {
    test('orders untouched Windows base ISO on cdrom0 + data seed on cdrom1 (with Enter ack), and Linux seed ISO on cdrom0 + base ISO on cdrom1', () => {
      const winLayout = resolveUnattendedCdromLayout(
        '/opt/infinibay/iso/windows11.iso',
        '/opt/infinibay/iso/temp/win-seed.iso',
        true,
        true
      )
      expect(winLayout).toEqual({
        isoPath: '/opt/infinibay/iso/windows11.iso',
        extraCdroms: ['/opt/infinibay/iso/temp/win-seed.iso'],
        windowsBootPromptAckNeeded: true
      })

      const linuxLayout = resolveUnattendedCdromLayout(
        '/opt/infinibay/iso/ubuntu.iso',
        '/opt/infinibay/iso/temp/ubuntu-seed.iso',
        true,
        false
      )
      expect(linuxLayout).toEqual({
        isoPath: '/opt/infinibay/iso/temp/ubuntu-seed.iso',
        extraCdroms: ['/opt/infinibay/iso/ubuntu.iso'],
        windowsBootPromptAckNeeded: false
      })

      const legacyLayout = resolveUnattendedCdromLayout(
        '/opt/infinibay/iso/windows11.iso',
        '/opt/infinibay/iso/temp/repacked.iso',
        false,
        false
      )
      expect(legacyLayout).toEqual({
        isoPath: '/opt/infinibay/iso/temp/repacked.iso',
        extraCdroms: [],
        windowsBootPromptAckNeeded: false
      })
    })

    test('mounts untouched Windows ISO on cdrom0, data seed on cdrom1, and virtio-win.iso on cdrom2 with bootOnce=cdrom', () => {
      const builder = new HyperionSpecBuilder({
        vmId: 'vm-multi-cd-test',
        name: 'Win11-Seed',
        internalName: 'win11-seed-internal',
        os: 'windows11',
        cpuCores: 8,
        ramGB: 16
      })
      builder
        .addCdrom('/opt/infinibay/iso/windows11.iso')
        .setBootOrder(['c'], { once: 'd' })
        .addSecondCdrom('/opt/infinibay/iso/temp/seed-1234.iso')
        .addSecondCdrom('/opt/infinibay/iso/permanent/virtio-win.iso')

      const spec = builder.buildSpec()
      expect(spec.cdroms).toEqual([
        { id: 'cdrom0', path: '/opt/infinibay/iso/windows11.iso', readonly: true },
        { id: 'cdrom1', path: '/opt/infinibay/iso/temp/seed-1234.iso', readonly: true },
        { id: 'cdrom2', path: '/opt/infinibay/iso/permanent/virtio-win.iso', readonly: true }
      ])
      expect(spec.bootOrder).toEqual(['disk'])
      expect(spec.bootOnce).toBe('cdrom')
    })
  })

  describe('InstallLogService — Live-CD Premature Eject Regression Guard', () => {
    test('never marks setupComplete or ejects CD-ROMs on Ubuntu Subiquity/Curtin shutdown webhooks (prevents SquashFS -EIO freeze)', async () => {
      // Exact webhook emitted by Ubuntu 26.04 Subiquity BEFORE systemd-shutdown execs off Live CD SquashFS
      expect(
        shouldMarkSetupCompleteFromInstallLog(
          'subiquity/Shutdown/shutdown',
          'debug',
          'curtin',
          '[finish] subiquity/Shutdown/shutdown - mode=REBOOT (SUCCESS)'
        )
      ).toBe(false)

      // End-to-end parseIncomingInstallPayload -> appendInstallLog must NOT flip setupComplete or eject CD-ROMs
      const parsedUbuntuShutdown = parseIncomingInstallPayload({
        event_type: 'finish',
        name: 'subiquity/Shutdown/shutdown',
        description: 'mode=REBOOT',
        level: 'INFO',
        result: 'SUCCESS'
      })
      await appendInstallLog({ machineId: 'vm-ubuntu-eject-guard', ...parsedUbuntuShutdown })
      await new Promise((resolve) => setImmediate(resolve))
      expect(mockInstallLogCreate).toHaveBeenCalledTimes(1)
      expect(mockConfigUpdateMany).not.toHaveBeenCalled()
      expect(mockEjectAllCdroms).not.toHaveBeenCalled()

      // Late-command echo emitted inside Subiquity live environment
      expect(
        shouldMarkSetupCompleteFromInstallLog(
          'subiquity/Late/run_user_supplied/command_30',
          'debug',
          'curtin',
          '[finish] subiquity/Late/run_user_supplied/command_30 - echo "=== Installation Complete ===" (SUCCESS)'
        )
      ).toBe(false)

      // Chroot post-install hook before reboot (Fedora / Ubuntu)
      expect(
        shouldMarkSetupCompleteFromInstallLog(
          'post_install_complete',
          'info',
          'fedora',
          'Installation complete'
        )
      ).toBe(false)

      // Genuine post-boot Windows FirstLogon completion DOES flip setupComplete and eject ISOs
      expect(
        shouldMarkSetupCompleteFromInstallLog(
          'install_complete',
          'info',
          'windows',
          'Windows unattended setup completed'
        )
      ).toBe(true)

      await appendInstallLog({
        machineId: 'vm-win-complete-ok',
        phase: 'install_complete',
        level: 'info',
        source: 'windows',
        message: 'Windows unattended setup completed'
      })
      await new Promise((resolve) => setImmediate(resolve))
      expect(mockConfigUpdateMany).toHaveBeenCalledWith({
        where: { machineId: 'vm-win-complete-ok', setupComplete: { not: true } },
        data: { setupComplete: true }
      })
      expect(mockEjectAllCdroms).toHaveBeenCalledWith('vm-win-complete-ok')

      // Error-level events must never mark setupComplete
      expect(
        shouldMarkSetupCompleteFromInstallLog(
          'install_complete',
          'error',
          'windows',
          'Installation failed'
        )
      ).toBe(false)
    })
  })
})
