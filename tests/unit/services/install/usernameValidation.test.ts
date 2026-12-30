import 'reflect-metadata'
import { describe, it, expect } from '@jest/globals'
import {
  validateAutoinstallUsername,
  assertValidAutoinstallUsername,
  isReservedUsernameForOs,
  WINDOWS_RESERVED_USERNAMES,
  UBUNTU_DEBIAN_RESERVED_USERNAMES,
  FEDORA_RHEL_RESERVED_USERNAMES
} from '../../../../app/services/install/usernameValidation'
import { CloudInitInstaller } from '../../../../app/services/cloudInitInstaller'
import { KickstartInstaller } from '../../../../app/services/kickstartInstaller'
import { UnattendedWindowsManager } from '../../../../app/services/unattendedWindowsManager'

describe('autoinstall username validation (OS-aware)', () => {
  describe('Windows (windows10 / windows11)', () => {
    it.each([
      'Administrator',
      'administrator',
      'ADMINISTRATOR',
      'Guest',
      'guest',
      'DefaultAccount',
      'WDAGUtilityAccount',
      'defaultuser0',
      'Administrators',
      'Users',
      'Guests',
      'System',
      'LocalService',
      'NetworkService',
      'Public',
      'Default',
      'ComputerName',
      'CON',
      'con',
      'PRN',
      'AUX',
      'NUL',
      'COM1',
      'com9',
      'LPT1',
      'lpt9',
      'Everyone',
      'None'
    ])('rejects Windows reserved name "%s"', (name) => {
      const res11 = validateAutoinstallUsername(name, 'WINDOWS11')
      expect(res11.valid).toBe(false)
      expect(res11.code).toBe('reserved')
      expect(res11.osFamily).toBe('windows')
      expect(res11.reason).toContain('Windows')
      expect(isReservedUsernameForOs(name, 'windows10')).toBe(true)
    })

    it('allows normal Windows usernames including admin and mixed case', () => {
      for (const name of ['sofia', 'Sofia_Dev', 'admin', 'infinibay', 'jdoe-01']) {
        const res = validateAutoinstallUsername(name, 'windows11')
        expect(res.valid).toBe(true)
        expect(res.normalized).toBe(name)
      }
    })

    it('enforces Windows 20-character SAM limit and safe charset', () => {
      const tooLong = validateAutoinstallUsername('a'.repeat(21), 'windows11')
      expect(tooLong.valid).toBe(false)
      expect(tooLong.code).toBe('too_long')

      const badChars = validateAutoinstallUsername('bad user!', 'windows10')
      expect(badChars.valid).toBe(false)
      expect(badChars.code).toBe('invalid_format')
    })

    it('UnattendedWindowsManager rejects reserved Windows usernames', () => {
      expect(() => new UnattendedWindowsManager(11, 'Administrator', 'Pass123!', undefined, []))
        .toThrow(/reserved by Windows/i)
      expect(() => new UnattendedWindowsManager(10, 'CON', 'Pass123!', undefined, []))
        .toThrow(/reserved by Windows/i)
    })
  })

  describe('Ubuntu & Debian (cloud-init / subiquity)', () => {
    it.each([
      'root',
      'Root',
      'ROOT',
      'admin',
      'ADMIN',
      'daemon',
      'bin',
      'sys',
      'sync',
      'www-data',
      'nobody',
      'nogroup',
      'sudo',
      'adm',
      'gdm',
      'sshd',
      'syslog',
      'messagebus',
      'netplan',
      'libvirt-qemu',
      'systemd-network',
      'systemd-resolve',
      'polkitd',
      'colord',
      'avahi',
      'x11',
      'X11',
      'xfs',
      'pipewire',
      'docker',
      'chrony',
      'mysql',
      'postgres'
    ])('rejects Ubuntu/Debian reserved name "%s"', (name) => {
      const resUbuntu = validateAutoinstallUsername(name, 'ubuntu-24.04')
      expect(resUbuntu.valid).toBe(false)
      expect(resUbuntu.code).toBe('reserved')
      expect(resUbuntu.osFamily).toBe('ubuntu')
      expect(resUbuntu.reason).toContain('Ubuntu')

      const resDebian = validateAutoinstallUsername(name, 'debian-12')
      expect(resDebian.valid).toBe(false)
      expect(resDebian.code).toBe('reserved')
      expect(resDebian.osFamily).toBe('debian')
    })

    it('allows valid lowercase Ubuntu usernames (including ubuntu and infinibay)', () => {
      for (const name of ['sofia', 'testuser', 'ubuntu', 'infinibay', 'dev_01', 'alice-k']) {
        const res = validateAutoinstallUsername(name, 'UBUNTU')
        expect(res.valid).toBe(true)
        expect(res.normalized).toBe(name)
      }
    })

    it('rejects uppercase, leading digit, leading hyphen, and >32 chars on Ubuntu (Subiquity rules)', () => {
      expect(validateAutoinstallUsername('Sofia', 'ubuntu').code).toBe('invalid_format')
      expect(validateAutoinstallUsername('1user', 'ubuntu').code).toBe('invalid_format')
      expect(validateAutoinstallUsername('-alice', 'ubuntu').code).toBe('invalid_format')
      expect(validateAutoinstallUsername('a'.repeat(33), 'ubuntu').code).toBe('too_long')
    })

    it('CloudInitInstaller rejects reserved Ubuntu usernames', () => {
      expect(() => new CloudInitInstaller('root', 'Pass123!', []))
        .toThrow(/reserved by Ubuntu/i)
      expect(() => new CloudInitInstaller('admin', 'Pass123!', []))
        .toThrow(/reserved by Ubuntu/i)
      expect(() => new CloudInitInstaller('x11', 'Pass123!', []))
        .toThrow(/reserved by Ubuntu/i)
    })
  })

  describe('Fedora & RHEL family (kickstart / anaconda)', () => {
    it.each([
      'root',
      'Root',
      'admin',
      'bin',
      'daemon',
      'adm',
      'lp',
      'sync',
      'shutdown',
      'halt',
      'mail',
      'operator',
      'games',
      'ftp',
      'nobody',
      'home',
      'system',
      'boot',
      'etc',
      'usr',
      'var',
      'tmp',
      'wheel',
      'gdm',
      'polkitd',
      'chrony',
      'colord',
      'avahi',
      'tss',
      'geoclue',
      'rtkit',
      'flatpak',
      'pipewire',
      'abrt',
      'dbus',
      'sshd',
      'systemd-coredump',
      'systemd-resolve',
      'x11',
      'X11',
      'liveuser',
      'qemu'
    ])('rejects Fedora/RHEL reserved name "%s"', (name) => {
      const resFedora = validateAutoinstallUsername(name, 'FEDORA')
      expect(resFedora.valid).toBe(false)
      expect(resFedora.code).toBe('reserved')
      expect(resFedora.osFamily).toBe('fedora')
      expect(resFedora.reason).toContain('Fedora')

      const resRhel = validateAutoinstallUsername(name, 'rocky9')
      expect(resRhel.valid).toBe(false)
      expect(resRhel.code).toBe('reserved')
      expect(resRhel.osFamily).toBe('rhel')
    })

    it('allows valid Fedora usernames', () => {
      for (const name of ['sofia', 'testuser', 'ops', 'infinibay', 'dev_user-1']) {
        const res = validateAutoinstallUsername(name, 'fedora')
        expect(res.valid).toBe(true)
        expect(res.normalized).toBe(name)
      }
    })

    it('rejects leading hyphen, leading digit, and >32 chars on Fedora', () => {
      expect(validateAutoinstallUsername('-alice', 'fedora').code).toBe('invalid_format')
      expect(validateAutoinstallUsername('12345', 'fedora').code).toBe('invalid_format')
      expect(validateAutoinstallUsername('a'.repeat(33), 'fedora').code).toBe('too_long')
    })

    it('KickstartInstaller rejects reserved Fedora usernames', () => {
      expect(() => new KickstartInstaller('root', 'Pass123!', []))
        .toThrow(/reserved by Fedora/i)
      expect(() => new KickstartInstaller('gdm', 'Pass123!', []))
        .toThrow(/reserved by Fedora/i)
      expect(() => new KickstartInstaller('x11', 'Pass123!', []))
        .toThrow(/reserved by Fedora/i)
    })
  })

  describe('OS differentiation and edge cases', () => {
    it('differentiates OS-specific reserved accounts accurately', () => {
      // `administrator` is reserved on Windows, not on Ubuntu/Fedora
      expect(isReservedUsernameForOs('administrator', 'windows11')).toBe(true)
      expect(isReservedUsernameForOs('administrator', 'ubuntu')).toBe(false)
      expect(isReservedUsernameForOs('administrator', 'fedora')).toBe(false)

      // `www-data` is reserved on Ubuntu/Fedora, not on Windows
      expect(isReservedUsernameForOs('www-data', 'ubuntu')).toBe(true)
      expect(isReservedUsernameForOs('www-data', 'windows11')).toBe(false)

      // `home` / `etc` / `usr` are blocked by Anaconda on Fedora
      expect(isReservedUsernameForOs('home', 'fedora')).toBe(true)
      expect(isReservedUsernameForOs('etc', 'fedora')).toBe(true)

      // `con` / `nul` / `com1` are DOS reserved devices on Windows
      expect(isReservedUsernameForOs('con', 'windows10')).toBe(true)
      expect(isReservedUsernameForOs('com1', 'windows11')).toBe(true)
    })

    it('rejects empty/whitespace usernames and trims valid usernames', () => {
      expect(validateAutoinstallUsername('', 'ubuntu').code).toBe('empty')
      expect(validateAutoinstallUsername('   ', 'windows11').code).toBe('empty')
      expect(assertValidAutoinstallUsername('  sofia  ', 'ubuntu')).toBe('sofia')
    })

    it('keeps non-empty reserved sets for all major OS families', () => {
      expect(WINDOWS_RESERVED_USERNAMES.size).toBeGreaterThan(40)
      expect(UBUNTU_DEBIAN_RESERVED_USERNAMES.size).toBeGreaterThan(100)
      expect(FEDORA_RHEL_RESERVED_USERNAMES.size).toBeGreaterThan(100)
    })
  })
})
