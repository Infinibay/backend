import { EventEmitter } from 'events'
import fs from 'fs'
import net from 'net'
import { NodeTelemetryRelay, TelemetryPostResult } from '../../../agent/NodeTelemetryRelay'

class MockSocket extends EventEmitter {
  connect = jest.fn()
  setTimeout = jest.fn()
  destroy = jest.fn()
  write = jest.fn()
}

describe('NodeTelemetryRelay', () => {
  let sockets: MockSocket[]
  let readdirSpy: jest.SpyInstance
  let existsSpy: jest.SpyInstance
  let socketCtorSpy: jest.SpyInstance
  let postMock: jest.Mock<Promise<TelemetryPostResult>, [unknown]>
  let logs: Array<{ level: string, msg: string }>
  let relay: NodeTelemetryRelay

  beforeEach(() => {
    jest.useFakeTimers()
    sockets = []
    logs = []
    postMock = jest.fn().mockResolvedValue({ status: 200, text: '{"ok":true}' })
    readdirSpy = jest.spyOn(fs, 'readdirSync').mockReturnValue([] as any)
    existsSpy = jest.spyOn(fs, 'existsSync').mockReturnValue(true)
    socketCtorSpy = jest.spyOn(net, 'Socket').mockImplementation(() => {
      const s = new MockSocket()
      sockets.push(s)
      return s as unknown as net.Socket
    })
  })

  afterEach(() => {
    relay?.stop()
    jest.useRealTimers()
    readdirSpy.mockRestore()
    existsSpy.mockRestore()
    socketCtorSpy.mockRestore()
  })

  function createRelay () {
    relay = new NodeTelemetryRelay({
      socketDir: '/tmp/test-sockets',
      nodeName: 'compute-1',
      post: postMock,
      log: (level, msg) => logs.push({ level, msg })
    })
    return relay
  }

  it('discovers only .socket files, ignores .sock and other files, and connects', () => {
    readdirSpy.mockReturnValue(['vm-1.socket', 'vm-1.sock', 'readme.txt', 'vm-2.socket'] as any)
    createRelay().start()

    expect(sockets).toHaveLength(2)
    expect(sockets[0].connect).toHaveBeenCalledWith('/tmp/test-sockets/vm-1.socket')
    expect(sockets[1].connect).toHaveBeenCalledWith('/tmp/test-sockets/vm-2.socket')
  })

  it('handles missing socket directory gracefully during scan', () => {
    readdirSpy.mockImplementation(() => { throw new Error('ENOENT') })
    expect(() => createRelay().start()).not.toThrow()
    expect(sockets).toHaveLength(0)
  })

  it('forwards allowed NDJSON message types, ignores others and malformed JSON, and handles partial chunks', async () => {
    readdirSpy.mockReturnValue(['vm-1.socket'] as any)
    createRelay().start()
    sockets[0].emit('connect')

    // Non-JSON, dropped type (keep_alive), valid metrics split across 2 chunks
    sockets[0].emit('data', Buffer.from('not-json\n{"type":"keep_alive"}\n{"type":"met'))
    sockets[0].emit('data', Buffer.from('rics","cpu":42}\n\n'))

    jest.advanceTimersByTime(2_100)
    await Promise.resolve()

    expect(postMock).toHaveBeenCalled()
    const payload = postMock.mock.calls[0][0] as any
    expect(payload.nodeName).toBe('compute-1')
    expect(payload.frames).toHaveLength(1)
    expect(payload.frames[0]).toMatchObject({
      vmId: 'vm-1',
      seq: 1,
      message: { type: 'metrics', cpu: 42 }
    })
    expect(payload.connections).toHaveLength(1)
    expect(payload.connections[0].isConnected).toBe(true)
  })

  it('flushes latency-sensitive messages (response / request_pending_scripts) immediately', async () => {
    readdirSpy.mockReturnValue(['vm-1.socket'] as any)
    createRelay().start()
    sockets[0].emit('connect')
    postMock.mockClear()

    sockets[0].emit('data', Buffer.from(JSON.stringify({ type: 'response', id: 'cmd-1', success: true }) + '\n'))
    await Promise.resolve()

    expect(postMock).toHaveBeenCalledTimes(1)
    const body = postMock.mock.calls[0][0] as any
    expect(body.frames[0].message.type).toBe('response')
  })

  it('delivers signed envelopes to connected VMs and returns false when missing/disconnected/write fails', () => {
    readdirSpy.mockReturnValue(['vm-1.socket'] as any)
    const r = createRelay()
    r.start()

    // Not connected yet
    expect(r.deliverToVm('vm-1', { type: 'signed' })).toBe(false)
    expect(r.deliverToVm('unknown-vm', { type: 'signed' })).toBe(false)

    // Connected -> writes NDJSON line
    sockets[0].emit('connect')
    expect(r.deliverToVm('vm-1', { type: 'signed', v: 1 })).toBe(true)
    expect(sockets[0].write).toHaveBeenCalledWith('{"type":"signed","v":1}\n')

    // Write error -> returns false and warns
    sockets[0].write.mockImplementationOnce(() => { throw new Error('EPIPE') })
    expect(r.deliverToVm('vm-1', { type: 'signed' })).toBe(false)
    expect(logs.some(l => l.level === 'warn' && l.msg.includes('deliverToVm write failed'))).toBe(true)
  })

  it('resets socket fail-closed on receive buffer overflow', () => {
    readdirSpy.mockReturnValue(['vm-1.socket'] as any)
    createRelay().start()
    sockets[0].emit('connect')

    // Exceeds default 8 MiB receive buffer cap without newline
    const huge = Buffer.alloc(9 * 1024 * 1024, 'a')
    sockets[0].emit('data', huge)

    expect(sockets[0].destroy).toHaveBeenCalled()
    expect(logs.some(l => l.level === 'warn' && l.msg.includes('receive buffer overflow'))).toBe(true)
  })

  it('schedules reconnect with backoff on socket error/close and prunes removed socket files on scan', () => {
    readdirSpy.mockReturnValue(['vm-1.socket'] as any)
    createRelay().start()
    sockets[0].emit('connect')
    sockets[0].emit('close')

    // Reconnect fires after base delay (3000 * 1.5 = 4500ms)
    jest.advanceTimersByTime(4_600)
    expect(sockets.length).toBeGreaterThanOrEqual(2)

    // Socket file removed -> next scan tears down reader
    readdirSpy.mockReturnValue([] as any)
    jest.advanceTimersByTime(5_100)
    expect(sockets[sockets.length - 1].destroy).toHaveBeenCalled()
  })

  it('applies adaptive backoff on master rejection and recovers on subsequent snapshot', async () => {
    readdirSpy.mockReturnValue(['vm-1.socket'] as any)
    createRelay().start()
    sockets[0].emit('connect')

    postMock.mockResolvedValueOnce({ status: 503, text: 'unavailable' })
    sockets[0].emit('data', Buffer.from(JSON.stringify({ type: 'metrics', cpu: 10 }) + '\n'))

    jest.advanceTimersByTime(2_100)
    await Promise.resolve()
    await Promise.resolve()
    expect(postMock).toHaveBeenCalledTimes(1)

    // Plain flush ticks while failing must be skipped (backoff)
    jest.advanceTimersByTime(4_000)
    await Promise.resolve()
    expect(postMock).toHaveBeenCalledTimes(1)

    // Advance past snapshot backoff (15s * 2^1 = 30s) and let master recover
    postMock.mockResolvedValue({ status: 200, text: '{"ok":true}' })
    jest.advanceTimersByTime(35_000)
    await Promise.resolve()
    await Promise.resolve()

    expect(postMock.mock.calls.length).toBeGreaterThanOrEqual(2)
    expect(logs.some(l => l.msg.includes('telemetry link to master recovered'))).toBe(true)
  })

  it('drops oldest frames when ring buffer is full and tracks droppedFrames', async () => {
    const prevMax = process.env.NODE_TELEMETRY_MAX_FRAMES
    process.env.NODE_TELEMETRY_MAX_FRAMES = '3'
    try {
      readdirSpy.mockReturnValue(['vm-1.socket'] as any)
      createRelay().start()
      sockets[0].emit('connect')

      for (let i = 1; i <= 5; i++) {
        sockets[0].emit('data', Buffer.from(JSON.stringify({ type: 'metrics', idx: i }) + '\n'))
      }

      jest.advanceTimersByTime(2_100)
      await Promise.resolve()

      const payload = postMock.mock.calls[0][0] as any
      expect(payload.frames).toHaveLength(3)
      expect(payload.frames.map((f: any) => f.message.idx)).toEqual([3, 4, 5])
      expect(payload.connections[0].droppedFrames).toBe(2)
    } finally {
      if (prevMax === undefined) delete process.env.NODE_TELEMETRY_MAX_FRAMES
      else process.env.NODE_TELEMETRY_MAX_FRAMES = prevMax
    }
  })
})
