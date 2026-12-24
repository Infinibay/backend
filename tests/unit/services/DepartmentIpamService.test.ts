import {
  parseDepartmentSubnet,
  allocateIpForMachine,
  buildHyperionNetworkSecurityConfig
} from '../../../app/services/network/DepartmentIpamService'

describe('DepartmentIpamService', () => {
  it('parses /24 department subnet with gateway .1 and host range .2..254', () => {
    const parsed = parseDepartmentSubnet('10.10.1.0/24')
    expect(parsed).not.toBeNull()
    expect(parsed?.prefixLen).toBe(24)
    expect(parsed?.gatewayIp).toBe('10.10.1.1')
  })

  it('allocates sequential unique IPs starting at .10 and reuses existing valid localIP', async () => {
    const machines: Record<string, { id: string; departmentId: string; localIP: string | null }> = {
      'vm-1': { id: 'vm-1', departmentId: 'dept-1', localIP: null },
      'vm-2': { id: 'vm-2', departmentId: 'dept-1', localIP: null }
    }
    const prismaMock: any = {
      department: {
        findUnique: jest.fn().mockResolvedValue({ id: 'dept-1', ipSubnet: '10.10.1.0/24', gatewayIP: '10.10.1.1' })
      },
      machine: {
        findUnique: jest.fn(({ where }: any) => Promise.resolve(machines[where.id] ?? null)),
        findMany: jest.fn(({ where }: any) =>
          Promise.resolve(
            Object.values(machines).filter(
              (m) => m.departmentId === where.departmentId && m.localIP !== null && m.id !== where.id.not
            )
          )
        ),
        update: jest.fn(({ where, data }: any) => {
          machines[where.id].localIP = data.localIP
          return Promise.resolve(machines[where.id])
        })
      }
    }

    const alloc1 = await allocateIpForMachine(prismaMock, 'dept-1', 'vm-1')
    expect(alloc1).toEqual({
      assignedIp: '10.10.1.10',
      prefixLen: 24,
      gatewayIp: '10.10.1.1',
      dnsIp: '10.10.1.1'
    })

    const alloc2 = await allocateIpForMachine(prismaMock, 'dept-1', 'vm-2')
    expect(alloc2?.assignedIp).toBe('10.10.1.11')

    // Idempotent reuse on restart
    const alloc1Again = await allocateIpForMachine(prismaMock, 'dept-1', 'vm-1')
    expect(alloc1Again?.assignedIp).toBe('10.10.1.10')

    // Embedded DHCP & strict anti-spoofing ON by default
    const sec = buildHyperionNetworkSecurityConfig(alloc1)
    expect(sec?.networkIpConfig.embeddedDhcp).toBe(true)
    expect(sec?.networkIpConfig.antiSpoofing).toBe(true)
    expect(sec?.networkIpConfig.assignedIp).toBe('10.10.1.10')
  })
})
