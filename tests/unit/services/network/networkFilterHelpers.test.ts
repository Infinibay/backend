import {
  isValidFilterDomain,
  isValidIPv4OrCidr,
  normalizeFilterTarget,
  parseBulkFilterTargets
} from '../../../../app/services/network/networkFilterHelpers'
import { buildDnsmasqConfig } from '../../../../app/services/network/dnsmasqConfigBuilder'

describe('normalizeFilterTarget', () => {
  it('normalizes bare domains, wildcards, and URLs', () => {
    expect(normalizeFilterTarget('Facebook.COM')).toEqual({ target: 'facebook.com', targetType: 'DOMAIN' })
    expect(normalizeFilterTarget('*.ads.example.com.')).toEqual({ target: 'ads.example.com', targetType: 'DOMAIN' })
    expect(normalizeFilterTarget('https://www.facebook.com:443/watch?v=123#top')).toEqual({
      target: 'www.facebook.com',
      targetType: 'DOMAIN'
    })
  })

  it('normalizes hosts-file and AdBlock/uBlock lines', () => {
    expect(normalizeFilterTarget('0.0.0.0 doubleclick.net # tracker')).toEqual({
      target: 'doubleclick.net',
      targetType: 'DOMAIN'
    })
    expect(normalizeFilterTarget('127.0.0.1\tads.yahoo.com')).toEqual({
      target: 'ads.yahoo.com',
      targetType: 'DOMAIN'
    })
    expect(normalizeFilterTarget('||googlesyndication.com^$third-party')).toEqual({
      target: 'googlesyndication.com',
      targetType: 'DOMAIN'
    })
  })

  it('normalizes IPv4 addresses and CIDR blocks', () => {
    expect(normalizeFilterTarget('185.220.101.1')).toEqual({ target: '185.220.101.1', targetType: 'IP' })
    expect(normalizeFilterTarget('185.220.101.0/24')).toEqual({ target: '185.220.101.0/24', targetType: 'IP' })
    expect(normalizeFilterTarget('http://185.220.101.5:8080/bad')).toEqual({ target: '185.220.101.5', targetType: 'IP' })
  })

  it('rejects comments, boilerplate, invalid domains, and invalid CIDRs', () => {
    expect(normalizeFilterTarget('# comment')).toBeNull()
    expect(normalizeFilterTarget('! adblock header')).toBeNull()
    expect(normalizeFilterTarget('127.0.0.1 localhost')).toBeNull()
    expect(normalizeFilterTarget('notadomain')).toBeNull()
    expect(normalizeFilterTarget('185.220.101.0/33')).toBeNull()
    expect(isValidIPv4OrCidr('999.1.1.1')).toBe(false)
    expect(isValidFilterDomain('-bad.example.com')).toBe(false)
  })
})

describe('parseBulkFilterTargets', () => {
  it('deduplicates, ignores comments/blank lines, and counts skipped entries', () => {
    const raw = [
      '# Blocklist',
      '',
      'facebook.com',
      'https://facebook.com/login',
      '0.0.0.0 doubleclick.net',
      '185.220.101.0/24',
      'not_valid',
      '127.0.0.1 localhost'
    ].join('\n')

    const res = parseBulkFilterTargets(raw)
    expect(res.entries).toEqual([
      { target: 'facebook.com', targetType: 'DOMAIN' },
      { target: 'doubleclick.net', targetType: 'DOMAIN' },
      { target: '185.220.101.0/24', targetType: 'IP' }
    ])
    expect(res.skipped).toBe(2) // not_valid + localhost boilerplate
  })
})

describe('buildDnsmasqConfig domain filters', () => {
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

  it('emits address=/ NXDOMAIN and redirect lines and pins dhcp-option=6 to gatewayIP', () => {
    const { configContent } = buildDnsmasqConfig(baseSubnet, paths, {
      privateDnsEnabled: true,
      privateDnsDomain: 'default.local',
      domainFilters: [
        { domain: 'facebook.com', action: 'BLOCK' },
        { domain: 'facebook.com', action: 'BLOCK' }, // duplicate
        { domain: 'portal.example.com', action: 'REDIRECT', redirectTo: '10.10.1.50' }
      ]
    })

    expect(configContent).toContain('dhcp-option=6,10.10.1.1\n')
    expect(configContent).toContain('address=/facebook.com/')
    expect(configContent).toContain('address=/portal.example.com/10.10.1.50')
    expect(configContent.match(/address=\/facebook\.com\//g)?.length).toBe(1)
  })
})
