import {
  resolveUniqueDnsHostname,
  sanitizeDnsLabel
} from '../../../../app/services/network/dnsHostname'
import { buildDnsmasqConfig } from '../../../../app/services/network/dnsmasqConfigBuilder'

describe('sanitizeDnsLabel', () => {
  it('lowercases, replaces invalid chars with hyphens, and trims edges', () => {
    expect(sanitizeDnsLabel('My VM 01!')).toBe('my-vm-01')
    expect(sanitizeDnsLabel('---My_VM---')).toBe('my-vm')
    expect(sanitizeDnsLabel('*')).toBe('')
    expect(sanitizeDnsLabel('!!!')).toBe('')
    expect(sanitizeDnsLabel(null)).toBe('')
  })

  it('truncates labels to 63 chars without leaving a trailing hyphen', () => {
    const long = `${'a'.repeat(62)}-${'b'.repeat(20)}`
    const result = sanitizeDnsLabel(long)
    expect(result.length).toBeLessThanOrEqual(63)
    expect(result).toBe('a'.repeat(62))
  })
})

describe('resolveUniqueDnsHostname', () => {
  it('returns the sanitized base name when unused', () => {
    expect(resolveUniqueDnsHostname([], 'Ubuntu Dev')).toBe('ubuntu-dev')
  })

  it('appends -2, -3 on collision (including slug collisions like My VM vs my_vm)', () => {
    expect(resolveUniqueDnsHostname(['my-vm'], 'My VM')).toBe('my-vm-2')
    expect(resolveUniqueDnsHostname(['my-vm', 'my-vm-2'], 'my_vm')).toBe('my-vm-3')
  })

  it('falls back to desktop when the name has no valid DNS characters', () => {
    expect(resolveUniqueDnsHostname([], '🚀')).toBe('desktop')
    expect(resolveUniqueDnsHostname(['desktop'], '🚀')).toBe('desktop-2')
  })

  it('keeps total length <= 63 when appending collision suffixes', () => {
    const base = 'a'.repeat(63)
    const next = resolveUniqueDnsHostname([base], base)
    expect(next.length).toBe(63)
    expect(next).toBe(`${'a'.repeat(61)}-2`)
  })
})

describe('buildDnsmasqConfig Private DNS records', () => {
  const baseSubnet = {
    bridgeName: 'infinibr-test01',
    subnet: '10.10.1.0/24',
    networkAddress: '10.10.1.0',
    netmask: '255.255.255.0',
    gatewayIP: '10.10.1.1',
    dhcpStart: '10.10.1.10',
    dhcpEnd: '10.10.1.250'
  }
  const paths = {
    leasePath: '/tmp/test.leases',
    logPath: '/tmp/test.log'
  }

  it('emits host-record lines instead of wildcard address= and deduplicates collisions', () => {
    const { configContent } = buildDnsmasqConfig(baseSubnet, paths, {
      privateDnsEnabled: true,
      privateDnsDomain: 'default.local',
      dnsHosts: [
        { hostname: 'ubuntu', ipAddress: '10.10.1.10' },
        { hostname: 'ubuntu', ipAddress: '10.10.1.20' },
        { hostname: 'ubuntu-2', ipAddress: '10.10.1.20' },
        { hostname: '--Bad_Name--', ipAddress: '10.10.1.30' }
      ]
    })

    expect(configContent).toContain('host-record=ubuntu.default.local,10.10.1.10')
    expect(configContent).not.toContain('ubuntu.default.local,10.10.1.20')
    expect(configContent).toContain('host-record=ubuntu-2.default.local,10.10.1.20')
    expect(configContent).toContain('host-record=bad-name.default.local,10.10.1.30')
    expect(configContent).not.toContain('address=/')
  })
})
