import 'reflect-metadata'

jest.mock('@utils/VirtManager/graphicPortService', () => ({
  GraphicPortService: jest.fn().mockImplementation(() => ({
    getGraphicPort: jest.fn().mockResolvedValue(5901)
  }))
}))

jest.mock('@services/console/SpiceProxyService', () => ({
  getSpiceProxyService: jest.fn().mockReturnValue({
    ensureSession: jest.fn().mockResolvedValue({ listenPort: 5901 })
  })
}))

jest.mock('@services/console/InfiniGpuSessionManager', () => {
  const actual = jest.requireActual('@services/console/InfiniGpuSessionManager')
  return {
    ...actual,
    checkInfiniGpuHostHealth: jest.fn(),
    getInfiniGpuSessionManager: jest.fn(),
    notifyHostDaemonAttach: jest.fn().mockResolvedValue(true)
  }
})

import { MachineQueries } from '@main/graphql/resolvers/machine/resolver'
import { InfinibayContext } from '@main/utils/context'
import {
  checkInfiniGpuHostHealth,
  getInfiniGpuSessionManager,
  notifyHostDaemonAttach
} from '@services/console/InfiniGpuSessionManager'

describe('MachineQueries.graphicConnection (InfiniGPU health pre-check)', () => {
  const origEnv = { ...process.env }

  beforeEach(() => {
    jest.clearAllMocks()
    process.env = {
      ...origEnv,
      INFINIGPU_ENABLED: 'true',
      INFINIGPU_TCP_PORT: '9443',
      SPICE_PROXY_ENABLED: '0',
      TOKENKEY: 'test-jwt-secret'
    }
  })

  afterAll(() => {
    process.env = origEnv
  })

  const buildContext = () => ({
    prisma: {
      machine: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'vm-gpu-1',
          name: 'Workstation-DM',
          internalName: 'ws-dm-1',
          status: 'running',
          goldenImageBuildId: null,
          departmentId: null,
          department: null,
          node: { role: 'master', address: '127.0.0.1' },
          configuration: {
            graphicProtocol: 'infinigpu',
            graphicPort: 5901,
            graphicHost: '127.0.0.1',
            graphicPassword: '',
            gpuRenderNode: '/dev/dri/renderD128',
            qmpSocketPath: '/run/hyperion/vm-gpu-1.ctl'
          }
        })
      }
    },
    req: {
      headers: { host: '127.0.0.1:4000' },
      secure: false
    },
    user: { id: 'user-1', role: 'SUPER_ADMIN' },
    audit: { record: jest.fn().mockResolvedValue(undefined) }
  })

  it('refuses to issue an infinibay://connect ticket with SERVICE_UNAVAILABLE when infinigpu-host is unreachable', async () => {
    ;(checkInfiniGpuHostHealth as jest.Mock).mockResolvedValueOnce({
      healthy: false,
      url: 'http://127.0.0.1:9444/health',
      reason: 'fetch failed (ECONNREFUSED)'
    })
    const createSessionMock = jest.fn()
    ;(getInfiniGpuSessionManager as jest.Mock).mockReturnValue({ createSession: createSessionMock })

    const queries = new MachineQueries()
    await expect(
      queries.graphicConnection('vm-gpu-1', buildContext() as unknown as InfinibayContext)
    ).rejects.toMatchObject({
      message: expect.stringContaining('InfiniGPU streaming service is currently unavailable'),
      extensions: expect.objectContaining({
        code: 'SERVICE_UNAVAILABLE',
        service: 'infinigpu-host'
      })
    })

    expect(createSessionMock).not.toHaveBeenCalled()
    expect(notifyHostDaemonAttach).not.toHaveBeenCalled()
  })

  it('issues an infinibay://connect ticket when infinigpu-host /health succeeds', async () => {
    ;(checkInfiniGpuHostHealth as jest.Mock).mockResolvedValueOnce({
      healthy: true,
      url: 'http://127.0.0.1:9444/health',
      statusCode: 200
    })
    const createSessionMock = jest.fn().mockReturnValue({
      sessionId: 'sid-1',
      jti: 'jti-1',
      ticket: 'signed-payload.sig',
      machineId: 'vm-gpu-1',
      userId: 'user-1',
      renderNode: '/dev/dri/renderD128',
      protocol: 'infinigpu',
      fallbackSpiceLink: 'spice://127.0.0.1:5901',
      fallbackSpiceAvailable: true,
      createdAt: new Date(),
      expiresAt: new Date(Date.now() + 60_000)
    })
    ;(getInfiniGpuSessionManager as jest.Mock).mockReturnValue({ createSession: createSessionMock })

    const queries = new MachineQueries()
    const result = await queries.graphicConnection('vm-gpu-1', buildContext() as unknown as InfinibayContext)

    expect(result?.protocol).toBe('infinigpu')
    expect(result?.link).toContain('infinibay://connect?')
    expect(result?.link).toContain('ticket=signed-payload.sig')
    expect(createSessionMock).toHaveBeenCalledTimes(1)
    expect(notifyHostDaemonAttach).toHaveBeenCalledWith(
      'vm-gpu-1',
      5901,
      '/dev/dri/renderD128',
      '/run/hyperion/vm-gpu-1.ctl'
    )
  })
})
