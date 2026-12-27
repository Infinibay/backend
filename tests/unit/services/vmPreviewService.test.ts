import 'reflect-metadata'

jest.mock('@services/VirtioSocketWatcherService', () => ({
  getVirtioSocketWatcherServiceOrNull: jest.fn().mockReturnValue(null)
}))

import {
  VmPreviewService,
  VmPreviewUnavailableError,
  resolvePreviewPrivacyMode
} from '@services/console/VmPreviewService'
import type { WindowGeometrySnapshot } from '@services/VirtioSocketWatcherService'

function makeMockResponse (options: {
  status?: number
  body?: Buffer | string
  headers?: Record<string, string>
}): Response {
  const status = options.status ?? 200
  const headers = new Headers(options.headers ?? {})
  const buf = Buffer.isBuffer(options.body)
    ? options.body
    : Buffer.from(options.body ?? '', 'utf8')

  return {
    ok: status >= 200 && status < 300,
    status,
    headers,
    arrayBuffer: async () =>
      buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength),
    text: async () => buf.toString('utf8')
  } as unknown as Response
}

describe('resolvePreviewPrivacyMode', () => {
  it('defaults to windows blur when unset', () => {
    expect(resolvePreviewPrivacyMode({ isOwner: false })).toBe('windows')
    expect(resolvePreviewPrivacyMode({ isOwner: true })).toBe('windows')
  })

  it('prevents non-owners from downgrading privacy to none', () => {
    expect(
      resolvePreviewPrivacyMode({
        requested: 'none',
        isOwner: false,
        envDefault: 'windows',
        allowOwnerClear: true
      })
    ).toBe('windows')
  })

  it('allows owners to disable blur only when allowOwnerClear is explicitly enabled', () => {
    expect(
      resolvePreviewPrivacyMode({
        requested: 'none',
        isOwner: true,
        envDefault: 'windows',
        allowOwnerClear: false
      })
    ).toBe('windows')

    expect(
      resolvePreviewPrivacyMode({
        requested: 'none',
        isOwner: true,
        envDefault: 'windows',
        allowOwnerClear: true
      })
    ).toBe('none')
  })

  it('always permits stricter full blur and blocks downgrade from global full', () => {
    expect(
      resolvePreviewPrivacyMode({
        requested: 'full',
        isOwner: true,
        envDefault: 'windows'
      })
    ).toBe('full')

    expect(
      resolvePreviewPrivacyMode({
        requested: 'windows',
        isOwner: true,
        envDefault: 'full'
      })
    ).toBe('full')
  })
})

describe('VmPreviewService', () => {
  const sampleJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46])
  const sampleGeometry: WindowGeometrySnapshot = {
    screen_width: 1920,
    screen_height: 1080,
    reliable: true,
    source: 'x11',
    rects: [
      { x: 100, y: 80, width: 800, height: 600, kind: 'app' },
      { x: 0, y: 1040, width: 1920, height: 40, kind: 'dock' }
    ]
  }

  it('forwards HyperBus window geometry, caches in RAM within TTL, and deduplicates concurrent viewers', async () => {
    let fetchCount = 0
    let capturedBody: any = null

    const fetchImpl = jest.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      fetchCount += 1
      capturedBody = JSON.parse(String(init?.body ?? '{}'))
      await new Promise((resolve) => setTimeout(resolve, 25))
      return makeMockResponse({
        status: 200,
        body: sampleJpeg,
        headers: {
          'content-type': 'image/jpeg',
          etag: '"thumb-1-abcdef01"',
          'x-infinibay-frame-seq': '42',
          'x-infinibay-privacy-applied': 'windows',
          'x-infinibay-captured-at': String(Date.parse('2026-12-26T18:00:00.000Z')),
          'x-infinibay-thumb-width': '640',
          'x-infinibay-thumb-height': '360'
        }
      })
    }) as unknown as typeof fetch

    const svc = new VmPreviewService({
      ttlMs: 30_000,
      hostHttpUrl: 'http://127.0.0.1:9444',
      secret: 'test-secret',
      fetchImpl,
      getWindowGeometry: () => sampleGeometry
    })

    // 5 concurrent dashboard requests should trigger exactly 1 upstream capture (singleflight).
    const parallel = await Promise.all(
      Array.from({ length: 5 }, () =>
        svc.getPreview({ machineId: 'vm-1', privacyMode: 'windows', format: 'jpeg' })
      )
    )
    expect(fetchCount).toBe(1)
    expect(capturedBody.privacy_mode).toBe('windows')
    expect(capturedBody.windows.reliable).toBe(true)
    expect(capturedBody.windows.rects).toHaveLength(2)
    expect(parallel[0].bytes.equals(sampleJpeg)).toBe(true)
    expect(parallel[0].privacyApplied).toBe('windows')

    // Subsequent call within TTL serves directly from RAM cache.
    const cached = await svc.getPreview({ machineId: 'vm-1', privacyMode: 'windows', format: 'jpeg' })
    expect(fetchCount).toBe(1)
    expect(cached.cacheHit).toBe(true)
    expect(cached.etag).toBe('"thumb-1-abcdef01"')
  })

  it('reuses cached RAM bytes on upstream 304 Not Modified after TTL expires', async () => {
    let call = 0
    const seenIfNoneMatch: Array<string | undefined> = []

    const fetchImpl = jest.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      call += 1
      const hdrs = init?.headers as Record<string, string>
      seenIfNoneMatch.push(hdrs['If-None-Match'])
      if (call === 1) {
        return makeMockResponse({
          status: 200,
          body: sampleJpeg,
          headers: {
            'content-type': 'image/jpeg',
            etag: '"thumb-7-deadbeef"',
            'x-infinibay-frame-seq': '7',
            'x-infinibay-privacy-applied': 'full_fallback'
          }
        })
      }
      return makeMockResponse({
        status: 304,
        headers: { etag: '"thumb-7-deadbeef"' }
      })
    }) as unknown as typeof fetch

    const refreshMock = jest.fn().mockReturnValue(true)
    const svc = new VmPreviewService({
      ttlMs: 10,
      hostHttpUrl: 'http://127.0.0.1:9444',
      fetchImpl,
      getWindowGeometry: () => null,
      requestWindowGeometryRefresh: refreshMock
    })

    const first = await svc.getPreview({ machineId: 'vm-2', privacyMode: 'windows' })
    expect(first.privacyApplied).toBe('full_fallback')
    expect(refreshMock).toHaveBeenCalledWith('vm-2')

    await new Promise((resolve) => setTimeout(resolve, 20))

    const second = await svc.getPreview({ machineId: 'vm-2', privacyMode: 'windows' })
    expect(call).toBe(2)
    expect(seenIfNoneMatch[1]).toBe('"thumb-7-deadbeef"')
    expect(second.cacheHit).toBe(true)
    expect(second.bytes.equals(sampleJpeg)).toBe(true)
  })

  it('throws VmPreviewUnavailableError(404) when upstream has no live frame', async () => {
    const fetchImpl = jest.fn(async () =>
      makeMockResponse({ status: 404, body: '{"error":"no frame"}' })
    ) as unknown as typeof fetch

    const svc = new VmPreviewService({
      hostHttpUrl: 'http://127.0.0.1:9444',
      fetchImpl,
      getWindowGeometry: () => null
    })

    await expect(
      svc.getPreview({ machineId: 'vm-missing', privacyMode: 'windows' })
    ).rejects.toThrow(VmPreviewUnavailableError)
  })
})
