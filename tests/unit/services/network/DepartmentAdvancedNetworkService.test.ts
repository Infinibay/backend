import {
  formatEndpoint,
  resolveVpnEndpointHost
} from '../../../../app/services/network/DepartmentAdvancedNetworkService'

describe('resolveVpnEndpointHost', () => {
  it('prefers INFINIBAY_WG_ENDPOINT_HOST over all other sources', () => {
    expect(resolveVpnEndpointHost('192.168.18.5', {
      INFINIBAY_WG_ENDPOINT_HOST: 'vpn.example.com',
      GRAPHIC_HOST: 'vdi.example.com',
      HOST_IP: '10.0.0.2',
      APP_HOST: '192.168.18.5'
    })).toBe('vpn.example.com')
  })

  it('uses GRAPHIC_HOST before HOST_IP and APP_HOST when routable', () => {
    expect(resolveVpnEndpointHost('192.168.18.5', {
      GRAPHIC_HOST: 'vdi.example.com',
      HOST_IP: '10.0.0.2',
      APP_HOST: '192.168.18.5'
    })).toBe('vdi.example.com')
  })

  it('falls back to APP_HOST when GRAPHIC_HOST is localhost (docker-compose default)', () => {
    expect(resolveVpnEndpointHost('localhost', {
      GRAPHIC_HOST: 'localhost',
      APP_HOST: '192.168.18.5'
    })).toBe('192.168.18.5')
  })

  it('uses HOST_IP over APP_HOST when set to a routable address', () => {
    expect(resolveVpnEndpointHost('localhost', {
      GRAPHIC_HOST: 'localhost',
      HOST_IP: '10.0.0.5',
      APP_HOST: '192.168.18.5'
    })).toBe('10.0.0.5')
  })

  it('skips loopback HOST_IP and still picks APP_HOST', () => {
    expect(resolveVpnEndpointHost('localhost', {
      GRAPHIC_HOST: '',
      HOST_IP: '127.0.0.1',
      APP_HOST: '192.168.18.5'
    })).toBe('192.168.18.5')
  })

  it('falls back to requestHost when all env vars are unset or localhost', () => {
    expect(resolveVpnEndpointHost('192.168.18.5', {
      GRAPHIC_HOST: 'localhost',
      APP_HOST: 'localhost'
    })).toBe('192.168.18.5')
  })

  it('returns localhost only when nothing routable is available', () => {
    expect(resolveVpnEndpointHost('localhost', {
      GRAPHIC_HOST: '0.0.0.0',
      APP_HOST: '127.0.0.1'
    })).toBe('localhost')
  })
})

describe('formatEndpoint', () => {
  it('formats IPv4 and hostnames as host:port', () => {
    expect(formatEndpoint('192.168.18.5', 51820)).toBe('192.168.18.5:51820')
    expect(formatEndpoint('vpn.example.com', 51820)).toBe('vpn.example.com:51820')
  })

  it('brackets bare IPv6 literals', () => {
    expect(formatEndpoint('2001:db8::1', 51820)).toBe('[2001:db8::1]:51820')
    expect(formatEndpoint('[2001:db8::1]', 51820)).toBe('[2001:db8::1]:51820')
  })
})
