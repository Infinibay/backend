import express from 'express'
import request from 'supertest'
import {
  buildTarGzArchive,
  listTarGzEntries,
  MAX_ARCHIVE_UNCOMPRESSED_BYTES
} from '@services/diagnostics/ArchivePackager'
import { CanaryScanner } from '@services/diagnostics/CanaryScanner'
import {
  DiagnosticBundleService,
  DiagnosticCanaryBlockedError,
  DiagnosticRateLimitError
} from '@services/diagnostics/DiagnosticBundleService'
import { DiagnosticCorrelator } from '@services/diagnostics/DiagnosticCorrelator'
import { DiagnosticSanitizer } from '@services/diagnostics/DiagnosticSanitizer'
import { SummaryRenderer } from '@services/diagnostics/SummaryRenderer'
import {
  HELIOS_SHM_MAGIC_U32,
  HSB_DEFAULT_BASE,
  HSB_OFF_STICKY_DEVICE_LOST,
  HSB_OFF_SYNC_SLOTS,
  HSB_OFF_VRAM_HARD_LIMIT_BYTES,
  HSB_OFF_VRAM_PRESSURE_LEVEL,
  HSB_OFF_VRAM_USED_BYTES,
  parseHeliosShmHeader,
  QPC_DEFAULT_BASE,
  QPC_DEFAULT_STRIDE,
  QPC_OFF_CMD_HEAD,
  QPC_OFF_CMD_TAIL,
  SB_OFF_GUEST_STATE,
  SB_OFF_HOST_STATE,
  SB_OFF_MAGIC,
  SB_OFF_QUEUE_COUNT,
  SB_OFF_QUEUE_CTRL_STRIDE,
  SB_OFF_QUEUE_TABLE_OFFSET,
  SB_OFF_SESSION_EPOCH,
  SB_OFF_STATUS_BLOCK_OFFSET
} from '@services/diagnostics/collectors/L3HeliosCollector'
import type {
  DiagnosticCheckResult,
  DiagnosticLayerId,
  DiagnosticVmContext,
  LayerReport
} from '@services/diagnostics/types'

// Mock auth, permissions & prisma for Express route tests
jest.mock('@utils/jwtAuth', () => ({
  verifyRequestAuth: jest.fn()
}))

jest.mock('@main/permissions', () => ({
  PermissionService: jest.fn().mockImplementation(() => ({
    effectiveGrants: jest.fn().mockResolvedValue([]),
    can: jest.fn().mockResolvedValue(true)
  })),
  toScopeInstance: jest.fn((m: unknown) => m)
}))

jest.mock('@utils/database', () => ({
  __esModule: true,
  default: {
    machine: {
      findFirst: jest.fn()
    },
    $queryRaw: jest.fn().mockResolvedValue([{ '?column?': 1 }])
  }
}))

import { verifyRequestAuth } from '@utils/jwtAuth'
import prisma from '@utils/database'
import { createDiagnosticsRouter } from '@main/routes/diagnostics'

const SAMPLE_VM: DiagnosticVmContext = {
  vmId: 'vm-uuid-9876543210abcdef',
  vmName: 'Quasimorph-Workstation',
  internalName: 'infinibay-quasimorph-01',
  status: 'running',
  os: 'Windows 11',
  cpuCores: 8,
  ramGB: 16,
  diskSizeGB: 120,
  userId: 'user-uuid-111122223333',
  ownerEmail: 'alice.smith@acme-corp.example',
  ownerName: 'Alice Smith',
  nodeId: 'node-uuid-aaaa1111bbbb',
  nodeName: 'hypervisor-prod-01',
  departmentId: 'dept-uuid-cccc2222dddd',
  departmentName: 'Engineering',
  configuration: {
    graphicProtocol: 'infinigpu',
    graphicPort: 5901,
    gpuMode: 'shared',
    gpuRenderNode: '/dev/dri/renderD128',
    gpuVramMinMb: 1024,
    gpuVramMaxMb: 6144,
    qmpSocketPath: null,
    qemuPid: null,
    setupComplete: true,
    secureboot: false,
    uefiFirmware: '/usr/share/OVMF/OVMF_CODE.fd',
    enableAudio: true,
    enableUsbTablet: true
  }
}

function makePassCollector (layer: DiagnosticLayerId, id: string) {
  return async (): Promise<DiagnosticCheckResult[]> => [
    {
      id,
      layer,
      title: `${layer} Check`,
      status: 'pass',
      severity: 'info',
      summary: `Layer ${layer} healthy`,
      evidence: { ok: true },
      durationMs: 2
    }
  ]
}

describe('DiagnosticSanitizer (4-stage in-RAM Zero-PII scrubber)', () => {
  test('redacts JWTs, Bearer tokens, PEM keys, emails, IPs, IPv6, MACs, user paths, ticket/token, UNC, and window titles', () => {
    const sanitizer = new DiagnosticSanitizer({
      vmId: SAMPLE_VM.vmId,
      vmName: SAMPLE_VM.vmName,
      internalName: SAMPLE_VM.internalName,
      nodeName: SAMPLE_VM.nodeName,
      userEmail: SAMPLE_VM.ownerEmail,
      userName: SAMPLE_VM.ownerName,
      departmentName: SAMPLE_VM.departmentName
    })

    const fakeJwt = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c'
    const fakePem = '-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEA1234567890\n-----END RSA PRIVATE KEY-----'

    const payload = {
      vmRef: `Host ${SAMPLE_VM.nodeName} running ${SAMPLE_VM.vmName} (${SAMPLE_VM.internalName}) in ${SAMPLE_VM.departmentName}`,
      jwtLine: `Authorization: Bearer ${fakeJwt}`,
      pemLine: fakePem,
      emailLine: 'Contact alice.smith@acme-corp.example or andrés.garcía@empresa.es',
      ipLine: 'Public 203.0.113.42, LAN 192.168.1.42, Loopback 127.0.0.1',
      ipv6Line: 'Addr fe80::1a2b:3c4d:5e6f:7a8b%enp5s0 and ::1',
      macLine: 'NIC aa:bb:cc:dd:ee:ff',
      linuxPath: 'Error at /home/alice/Proyects/secret.ts:42',
      winPath: 'Crash in C:\\Users\\Bob\\AppData\\Local\\Temp\\dump.log',
      uncPath: 'Mounted \\\\FILESERVER01\\Finance\\Payroll.xlsx',
      querySecret: 'Connect ?ticket=abcDEF1234567890&token=xyzSECRET987654321',
      window_title: 'Payroll_2026.xlsx - Excel',
      password: 'SuperSecretDbPassword123!'
    }

    const scrubbed = sanitizer.scrubValue(payload)

    expect(scrubbed.vmRef).toBe('Host node-01 running vm-01 (vm-01) in dept-01')
    expect(scrubbed.jwtLine).not.toContain('eyJhbGci')
    expect(scrubbed.jwtLine).toContain('[REDACTED_SECRET]')
    expect(scrubbed.pemLine).toBe('[REDACTED_SECRET]')
    expect(scrubbed.emailLine).not.toContain('@')
    expect(scrubbed.emailLine).toContain('[REDACTED_EMAIL]')
    expect(scrubbed.ipLine).toContain('[REDACTED_PUB_IP]')
    expect(scrubbed.ipLine).toContain('[REDACTED_LAN_IP]')
    expect(scrubbed.ipLine).toContain('127.0.0.1')
    expect(scrubbed.ipv6Line).toContain('[REDACTED_IPV6]')
    expect(scrubbed.ipv6Line).toContain('::1')
    expect(scrubbed.macLine).toContain('[REDACTED_MAC]')
    expect(scrubbed.linuxPath).toBe('Error at /home/[USER]/Proyects/secret.ts:42')
    expect(scrubbed.winPath).toBe('Crash in C:\\Users\\[USER]\\AppData\\Local\\Temp\\dump.log')
    expect(scrubbed.uncPath).toContain('[REDACTED_UNC_PATH]')
    expect(scrubbed.querySecret).toContain('ticket=[REDACTED_SECRET]')
    expect(scrubbed.querySecret).toContain('token=[REDACTED_SECRET]')
    expect(scrubbed.window_title).toBe('[REDACTED_WINDOW_TITLE]')
    expect(scrubbed.password).toBe('[REDACTED_SECRET]')

    const stats = sanitizer.getStats()
    expect(stats.secretsRedacted).toBeGreaterThanOrEqual(4)
    expect(stats.emailsRedacted).toBeGreaterThanOrEqual(2)
    expect(stats.ipsRedacted).toBeGreaterThanOrEqual(3)
    expect(stats.macsRedacted).toBe(1)
    expect(stats.pathsRedacted).toBeGreaterThanOrEqual(3)
    expect(stats.windowTitlesRedacted).toBe(1)
  })

  test('short-name boundary guard prevents "Max"/"IT"/"Dev" from corrupting technical identifiers', () => {
    const sanitizer = new DiagnosticSanitizer({
      vmName: 'Dev',
      userName: 'Max',
      departmentName: 'IT'
    })

    const out = sanitizer.scrubValue({
      vram_max_mb: 8192,
      summary: 'device max_mb limit ok; owner Max in IT using Dev'
    })

    expect(out.vram_max_mb).toBe(8192)
    expect(out.summary).toContain('device')
    expect(out.summary).toContain('max_mb')
    expect(out.summary).toContain('owner user-01 in dept-01 using vm-01')
  })
})

describe('CanaryScanner (Fail-Closed 7 Static Categories + Dynamic Canaries)', () => {
  const staticCases: Array<{ category: string; sample: string }> = [
    { category: 'email', sample: 'owner leaked john.doe@company.org here' },
    {
      category: 'jwt_or_bearer',
      sample: 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJ1c2VyIn0.signature1234567890'
    },
    { category: 'pem_private_key', sample: '-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----' },
    { category: 'public_ipv4', sample: 'remote peer 198.51.100.25 connected' },
    { category: 'home_user_path', sample: 'stack /home/alice/app.ts and C:\\Users\\Bob\\file.txt' },
    { category: 'connection_secret', sample: 'uri query ticket=secretTicketValue998877' },
    { category: 'cookie_or_auth_header', sample: 'Cookie: session_id=supersecretcookie123' }
  ]

  test.each(staticCases)('detects static PII category: $category', ({ category, sample }) => {
    const scanner = new CanaryScanner({ includeEnvSecrets: false })
    const report = scanner.scan([{ path: 'report.json', content: JSON.stringify({ msg: sample }) }])

    expect(report.passed).toBe(false)
    expect(report.hitsCount).toBeGreaterThan(0)
    expect(report.categoriesHit).toContain(category)
    // Must NEVER echo the leaked secret value in the report!
    expect(JSON.stringify(report)).not.toContain(sample)
  })

  test('detects dynamic canaries: VM name, owner email, minted ticket, and env secret', () => {
    const prevTokenKey = process.env.TOKENKEY
    process.env.TOKENKEY = 'UltraSecretEnvTokenKey9999'
    try {
      const mintedTicket = 'eyJzaWQiOiJhYmNkIn0.hMacSignatureSecret1234567890abcdef'
      const scanner = new CanaryScanner({
        vmName: 'Quasimorph-Workstation',
        internalName: 'infinibay-quasimorph-01',
        ownerEmail: 'alice.smith@acme-corp.example',
        mintedTickets: [mintedTicket],
        includeEnvSecrets: true
      })

      const r1 = scanner.scan([{ path: 'summary.md', content: 'VM Quasimorph-Workstation failed' }])
      expect(r1.passed).toBe(false)
      expect(r1.categoriesHit).toContain('dynamic_vm_identity')

      const r2 = scanner.scan([{ path: 'summary.md', content: 'Ticket leaked: ' + mintedTicket }])
      expect(r2.passed).toBe(false)
      expect(r2.categoriesHit).toContain('dynamic_minted_ticket')

      const r3 = scanner.scan([{ path: 'summary.md', content: 'Env leak: UltraSecretEnvTokenKey9999' }])
      expect(r3.passed).toBe(false)
      expect(r3.categoriesHit).toContain('dynamic_env_secret')
    } finally {
      if (prevTokenKey === undefined) delete process.env.TOKENKEY
      else process.env.TOKENKEY = prevTokenKey
    }
  })

  test('passes clean scrubbed files with /home/[USER]/, C:\\Users\\[USER]\\, 127.0.0.1, and driver versions', () => {
    const scanner = new CanaryScanner({
      vmName: 'Quasimorph-Workstation',
      ownerEmail: 'alice.smith@acme-corp.example',
      includeEnvSecrets: false
    })

    const cleanReport = JSON.stringify({
      vm_pseudo: 'vm-01',
      driver_version: '550.120.0.1',
      loopback: '127.0.0.1',
      path1: '/home/[USER]/app.log',
      path2: 'C:\\Users\\[USER]\\AppData\\log.txt',
      redacted: 'ticket=[REDACTED_SECRET] Authorization: [REDACTED_SECRET]'
    })

    const gate = scanner.scan([{ path: 'report.json', content: cleanReport }])
    expect(gate.passed).toBe(true)
    expect(gate.hitsCount).toBe(0)
    expect(gate.categoriesHit).toEqual([])
    expect(gate.checkedBytes).toBe(Buffer.byteLength(cleanReport, 'utf8'))
  })
})

describe('DiagnosticCorrelator (RC-01..RC-08 & Cascade Suppression)', () => {
  const correlator = new DiagnosticCorrelator()

  test('RC-01: Win11 virtio-vsock stuck at 0x0B suppresses L5 agent & L6 preview cascades', () => {
    const checks: DiagnosticCheckResult[] = [
      {
        id: 'L2-VSOCK-01',
        layer: 'L2',
        title: 'VirtIO-Vsock Status',
        status: 'fail',
        severity: 'critical',
        summary: 'virtio-vsock stuck at 0x0B',
        evidence: { vsock_status_hex: '0x0B', vsock_driver_ok: false },
        durationMs: 5
      },
      {
        id: 'L5-HB-01',
        layer: 'L5',
        title: 'HyperBus Connection',
        status: 'fail',
        severity: 'critical',
        summary: 'Infiniservice offline',
        evidence: { connected: false },
        durationMs: 2
      },
      {
        id: 'L6-PRV-01',
        layer: 'L6',
        title: 'Preview Pipeline',
        status: 'warn',
        severity: 'warning',
        summary: 'No window geometry',
        evidence: { geom_cache_present: false },
        durationMs: 2
      }
    ]

    const result = correlator.correlate(checks)
    expect(result.rootCauses.map(r => r.id)).toEqual(['RC-01'])
    expect(result.rootCauses[0].suppressedCascadeIds).toEqual(expect.arrayContaining(['L5-HB-01', 'L6-PRV-01']))
    // Must NOT also fire RC-06 or RC-08 because RC-01 already explained them!
    expect(result.rootCauses.find(r => r.id === 'RC-06')).toBeUndefined()
    expect(result.rootCauses.find(r => r.id === 'RC-08')).toBeUndefined()
    expect(result.standaloneFindings).toEqual([])
  })

  test('RC-02: Helios SHM sync_slots stall & Q0 cmd backlog', () => {
    const checks: DiagnosticCheckResult[] = [
      {
        id: 'L3-SHM-01',
        layer: 'L3',
        title: 'Helios SHM',
        status: 'fail',
        severity: 'critical',
        summary: 'Q0 cmd head != tail stuck',
        evidence: { host_state: 2, guest_state: 2, q0_cmd_stuck: true, q0_cmd_pending_bytes: 4096 },
        durationMs: 55
      },
      {
        id: 'L3-SYNC-01',
        layer: 'L3',
        title: 'Helios sync_slots',
        status: 'fail',
        severity: 'critical',
        summary: 'Odd sync_slots stalled',
        evidence: { odd_sync_slots_detected: true, stalled_sync_slots: true },
        durationMs: 5
      }
    ]

    const result = correlator.correlate(checks)
    expect(result.rootCauses.map(r => r.id)).toContain('RC-02')
    expect(result.rootCauses[0].affectedLayers).toContain('L3')
  })

  test('RC-04: Protocol / version mismatch from headless probe exit code 3 + surfaces standalone warnings', () => {
    const checks: DiagnosticCheckResult[] = [
      {
        id: 'L4-VER-01',
        layer: 'L4',
        title: 'Protocol Version Parity',
        status: 'fail',
        severity: 'critical',
        summary: 'Version mismatch',
        evidence: { version_mismatch: true, exit_code: 3 },
        durationMs: 120
      },
      {
        id: 'L1-CLK-01',
        layer: 'L1',
        title: 'Host Clock',
        status: 'warn',
        severity: 'warning',
        summary: 'Clock drift warning',
        evidence: { drift_ms: 3500 },
        durationMs: 1
      }
    ]

    const result = correlator.correlate(checks)
    expect(result.rootCauses.map(r => r.id)).toContain('RC-04')
    expect(result.standaloneFindings.map(c => c.id)).toEqual(['L1-CLK-01'])
  })
})

describe('ArchivePackager (Deterministic In-RAM POSIX ustar .tar.gz)', () => {
  test('builds deterministic valid ustar .tar.gz with uid=0, gid=0, mtime=0, root/root and valid checksums', () => {
    const inputs = [
      { path: 'summary.md', content: '# Summary\nAll good.\n' },
      { path: 'report.json', content: JSON.stringify({ status: 'pass' }) },
      { path: 'manifest.json', content: JSON.stringify({ version: 1 }) }
    ]

    const gz1 = buildTarGzArchive(inputs, { rootPrefix: 'infinibay-diag-test' })
    const gz2 = buildTarGzArchive(inputs, { rootPrefix: 'infinibay-diag-test' })
    expect(gz1.equals(gz2)).toBe(true)

    const entries = listTarGzEntries(gz1)
    expect(entries.map(e => e.name)).toEqual([
      'infinibay-diag-test/summary.md',
      'infinibay-diag-test/report.json',
      'infinibay-diag-test/manifest.json'
    ])

    for (const entry of entries) {
      expect(entry.checksumValid).toBe(true)
      expect(entry.uid).toBe(0)
      expect(entry.gid).toBe(0)
      expect(entry.mtime).toBe(0)
      expect(entry.uname).toBe('root')
      expect(entry.gname).toBe('root')
      expect(entry.typeflag).toBe('0')
    }
    expect(entries[0].content.toString('utf8')).toBe('# Summary\nAll good.\n')
  })

  test('rejects path traversal and enforces 16 MiB size cap', () => {
    expect(() => buildTarGzArchive([{ path: '../escape.txt', content: 'x' }])).toThrow(/Unsafe tar entry path/)
    expect(() =>
      buildTarGzArchive(
        [{ path: 'huge.bin', content: Buffer.alloc(1024) }],
        { maxUncompressedBytes: 512 }
      )
    ).toThrow(/size cap/)
    expect(MAX_ARCHIVE_UNCOMPRESSED_BYTES).toBe(16 * 1024 * 1024)
  })
})

describe('SummaryRenderer (Spanish Executive Report)', () => {
  test('renders Problemas Encontrados at top & bottom with exact layer table counts', () => {
    const renderer = new SummaryRenderer()
    const layers: LayerReport[] = [
      {
        layer: 'L1',
        canonicalKey: 'L1_host_os_gpu_runtime',
        title: 'L1',
        status: 'pass',
        counts: { total: 4, pass: 4, warn: 0, fail: 0, skip: 0 },
        durationMs: 10,
        checks: []
      },
      {
        layer: 'L2',
        canonicalKey: 'L2_vmm_hyperion_qemu',
        title: 'L2',
        status: 'fail',
        counts: { total: 3, pass: 2, warn: 0, fail: 1, skip: 0 },
        durationMs: 12,
        checks: []
      }
    ]

    const md = renderer.render({
      bundleId: 'diag-0123456789abcdef0123456789abcdef',
      generatedDateUtc: '2026-12-30',
      overallStatus: 'fail',
      counts: { total: 7, pass: 6, warn: 0, fail: 1, skip: 0 },
      subject: {
        vmPseudo: 'vm-01',
        nodePseudo: 'node-01',
        os: 'Windows 11',
        status: 'running',
        hypervisor: 'hyperion',
        vcpuCount: 8,
        ramGb: 16,
        gpuMode: 'shared',
        graphicProtocol: 'infinigpu',
        debugModeActive: true,
        debugModeRemainingSec: 1200
      },
      rootCauses: [
        {
          id: 'RC-01',
          severity: 'critical',
          title: 'virtio-vsock atascado en 0x0B',
          summary: 'HyperBus no inicializa.',
          affectedLayers: ['L2', 'L5'],
          checkIds: ['L2-VSOCK-01'],
          evidence: { vsock_status_hex: '0x0B' },
          recommendedAction: 'Iniciar VirtioSocketWSP.',
          suppressedCascadeIds: ['L5-HB-01']
        }
      ],
      standaloneFindings: [],
      layers,
      canaryGate: { passed: true, hitsCount: 0, checkedBytes: 4096, categoriesScanned: 8, categoriesHit: [] }
    })

    const topIdx = md.indexOf('## Problemas Encontrados (Ordenados por Causa Raíz)')
    const tableIdx = md.indexOf('## Resumen por Capa (L1..L6)')
    const bottomIdx = md.indexOf('## Resumen Final — Problemas Encontrados')

    expect(topIdx).toBeGreaterThan(-1)
    expect(tableIdx).toBeGreaterThan(topIdx)
    expect(bottomIdx).toBeGreaterThan(tableIdx)
    expect(md).toContain('Canary Gate: `0 hits`')
    expect(md).toContain('| **L1** |')
    expect(md).toContain('| 4 | 4 | 0 | 0 | 0 | `PASS` |')
    expect(md).toContain('| 3 | 2 | 0 | 1 | 0 | `FAIL` |')
    expect(md).toContain('`RC-01`')
  })
})

describe('L3HeliosCollector binary SHM parser', () => {
  test('parses Superblock, HostStatusBlock sync_slots at 0x1100, and Q0 head/tail', () => {
    const buf = Buffer.alloc(16384, 0)
    buf.writeUInt32LE(HELIOS_SHM_MAGIC_U32, SB_OFF_MAGIC)
    buf.writeUInt32LE(4, SB_OFF_QUEUE_COUNT)
    buf.writeUInt32LE(QPC_DEFAULT_STRIDE, SB_OFF_QUEUE_CTRL_STRIDE)
    buf.writeBigUInt64LE(BigInt(HSB_DEFAULT_BASE), SB_OFF_STATUS_BLOCK_OFFSET)
    buf.writeBigUInt64LE(BigInt(QPC_DEFAULT_BASE), SB_OFF_QUEUE_TABLE_OFFSET)
    buf.writeBigUInt64LE(BigInt(7), SB_OFF_SESSION_EPOCH)
    buf.writeUInt32LE(2, SB_OFF_HOST_STATE)
    buf.writeUInt32LE(2, SB_OFF_GUEST_STATE)

    buf.writeUInt32LE(1, HSB_DEFAULT_BASE + HSB_OFF_STICKY_DEVICE_LOST)
    buf.writeBigUInt64LE(BigInt(2048 * 1024 * 1024), HSB_DEFAULT_BASE + HSB_OFF_VRAM_USED_BYTES)
    buf.writeBigUInt64LE(BigInt(4096 * 1024 * 1024), HSB_DEFAULT_BASE + HSB_OFF_VRAM_HARD_LIMIT_BYTES)
    buf.writeUInt32LE(1, HSB_DEFAULT_BASE + HSB_OFF_VRAM_PRESSURE_LEVEL)
    // Write odd value into sync_slots[3] at 0x1100 + 3*8
    buf.writeBigUInt64LE(BigInt(17), HSB_DEFAULT_BASE + HSB_OFF_SYNC_SLOTS + 3 * 8)

    // Write Q0 backlog: head=4096, tail=1024
    buf.writeBigUInt64LE(BigInt(4096), QPC_DEFAULT_BASE + QPC_OFF_CMD_HEAD)
    buf.writeBigUInt64LE(BigInt(1024), QPC_DEFAULT_BASE + QPC_OFF_CMD_TAIL)

    const parsed = parseHeliosShmHeader(buf)
    expect(parsed.magicOk).toBe(true)
    expect(parsed.hostState).toBe(2)
    expect(parsed.guestState).toBe(2)
    expect(parsed.sessionEpoch).toBe(7)
    expect(parsed.stickyDeviceLost).toBe(true)
    expect(parsed.vramUsedMb).toBe(2048)
    expect(parsed.vramHardLimitMb).toBe(4096)
    expect(parsed.vramPressureLevel).toBe(1)
    expect(parsed.oddSyncSlotCount).toBe(1)
    expect(parsed.nonZeroSyncSlots).toEqual([{ slot: 3, value: 17 }])
    expect(parsed.queues[0].cmdPendingBytes).toBe(3072)
  })
})

describe('DiagnosticBundleService & Express Routes (Fail-Closed 422, Download, Debug Mode)', () => {
  test('enforces fail-closed 422 on Canary Gate breach and never leaks matched secret', async () => {
    const svc = new DiagnosticBundleService({
      minRunIntervalMs: 0,
      collectors: {
        L1: makePassCollector('L1', 'L1-OS-01'),
        L2: makePassCollector('L2', 'L2-VMM-01'),
        L3: makePassCollector('L3', 'L3-HOST-01'),
        L4: makePassCollector('L4', 'L4-HOST-01'),
        L5: makePassCollector('L5', 'L5-HB-01'),
        L6: makePassCollector('L6', 'L6-DB-01')
      },
      // Simulate a deliberate sanitizer bypass to prove CanaryScanner fails closed!
      beforeCanaryScanHook: (files) =>
        files.map(f =>
          f.path === 'summary.md'
            ? { ...f, content: `${f.content}\nLEAKED_EMAIL: leaked.person@secret-domain.com` }
            : f
        )
    })

    await expect(svc.runDiagnostics(SAMPLE_VM, 'admin-1')).rejects.toThrow(DiagnosticCanaryBlockedError)

    // Verify Express route translates DiagnosticCanaryBlockedError into HTTP 422 with zero leaked text
    ;(verifyRequestAuth as jest.Mock).mockResolvedValue({ user: { id: 'admin-1' } })
    ;(prisma.machine.findFirst as jest.Mock).mockResolvedValue({
      id: SAMPLE_VM.vmId,
      name: SAMPLE_VM.vmName,
      internalName: SAMPLE_VM.internalName,
      status: SAMPLE_VM.status,
      os: SAMPLE_VM.os,
      cpuCores: SAMPLE_VM.cpuCores,
      ramGB: SAMPLE_VM.ramGB,
      diskSizeGB: SAMPLE_VM.diskSizeGB,
      userId: SAMPLE_VM.userId,
      nodeId: SAMPLE_VM.nodeId,
      departmentId: SAMPLE_VM.departmentId,
      configuration: SAMPLE_VM.configuration,
      user: { email: SAMPLE_VM.ownerEmail, firstName: 'Alice', lastName: 'Smith' },
      node: { name: SAMPLE_VM.nodeName },
      department: { name: SAMPLE_VM.departmentName }
    })

    const app = express()
    app.use(express.json())
    app.use('/api/diagnostics', createDiagnosticsRouter(() => svc))

    const res = await request(app)
      .post(`/api/diagnostics/vms/${SAMPLE_VM.vmId}/run`)
      .send({ includeHeadlessProbe: false })

    expect(res.status).toBe(422)
    expect(res.body.code).toBe('DIAGNOSTIC_SANITIZATION_GATE_BLOCKED')
    expect(res.body.canaryGate.passed).toBe(false)
    expect(res.body.canaryGate.categoriesHit).toContain('email')
    expect(JSON.stringify(res.body)).not.toContain('leaked.person@secret-domain.com')
    svc.dispose()
  })

  test('runs clean end-to-end diagnostic bundle, inspects, downloads valid .tar.gz, and manages bounded debug mode', async () => {
    const svc = new DiagnosticBundleService({
      minRunIntervalMs: 3000,
      collectors: {
        L1: makePassCollector('L1', 'L1-OS-01'),
        L2: makePassCollector('L2', 'L2-VMM-01'),
        L3: makePassCollector('L3', 'L3-HOST-01'),
        L4: makePassCollector('L4', 'L4-HOST-01'),
        L5: makePassCollector('L5', 'L5-HB-01'),
        L6: makePassCollector('L6', 'L6-DB-01')
      }
    })

    ;(verifyRequestAuth as jest.Mock).mockResolvedValue({ user: { id: 'admin-1' } })
    ;(prisma.machine.findFirst as jest.Mock).mockResolvedValue({
      id: SAMPLE_VM.vmId,
      name: SAMPLE_VM.vmName,
      internalName: SAMPLE_VM.internalName,
      status: SAMPLE_VM.status,
      os: SAMPLE_VM.os,
      cpuCores: SAMPLE_VM.cpuCores,
      ramGB: SAMPLE_VM.ramGB,
      diskSizeGB: SAMPLE_VM.diskSizeGB,
      userId: SAMPLE_VM.userId,
      nodeId: SAMPLE_VM.nodeId,
      departmentId: SAMPLE_VM.departmentId,
      configuration: SAMPLE_VM.configuration,
      user: { email: SAMPLE_VM.ownerEmail, firstName: 'Alice', lastName: 'Smith' },
      node: { name: SAMPLE_VM.nodeName },
      department: { name: SAMPLE_VM.departmentName }
    })

    const app = express()
    app.use(express.json())
    app.use('/api/diagnostics', createDiagnosticsRouter(() => svc))

    // 1. Debug mode clamping (5..120 min)
    const dbgEnable = await request(app)
      .post(`/api/diagnostics/vms/${SAMPLE_VM.vmId}/debug-mode`)
      .send({ enabled: true, ttlMinutes: 999 })
    expect(dbgEnable.status).toBe(200)
    expect(dbgEnable.body.enabled).toBe(true)
    expect(dbgEnable.body.ttlMinutes).toBe(120)

    const dbgMin = await request(app)
      .post(`/api/diagnostics/vms/${SAMPLE_VM.vmId}/debug-mode`)
      .send({ enabled: true, ttlMinutes: 1 })
    expect(dbgMin.status).toBe(200)
    expect(dbgMin.body.ttlMinutes).toBe(5)

    // 2. Run diagnostics
    const runRes = await request(app)
      .post(`/api/diagnostics/vms/${SAMPLE_VM.vmId}/run`)
      .send({ includeHeadlessProbe: false })
    expect(runRes.status).toBe(200)
    expect(runRes.body.canaryGate.passed).toBe(true)
    expect(runRes.body.canaryGate.hitsCount).toBe(0)
    const bundleId: string = runRes.body.bundleId

    // 3. Rate limit triggers on immediate second run
    await expect(svc.runDiagnostics(SAMPLE_VM, 'admin-1')).rejects.toThrow(DiagnosticRateLimitError)

    // 4. Inspect cached bundle
    const inspectRes = await request(app).get(`/api/diagnostics/bundles/${bundleId}`)
    expect(inspectRes.status).toBe(200)
    expect(inspectRes.body.bundleId).toBe(bundleId)

    // 5. Download `.tar.gz` and verify archive entries
    const dlRes = await request(app)
      .post(`/api/diagnostics/bundles/${bundleId}/download`)
      .buffer(true)
      .parse((res, cb) => {
        const chunks: Buffer[] = []
        res.on('data', (c: Buffer) => chunks.push(c))
        res.on('end', () => cb(null, Buffer.concat(chunks)))
      })
    expect(dlRes.status).toBe(200)
    expect(dlRes.headers['content-type']).toContain('application/gzip')

    const entries = listTarGzEntries(dlRes.body as Buffer)
    expect(entries.some(e => e.name.endsWith('/summary.md'))).toBe(true)
    expect(entries.some(e => e.name.endsWith('/report.json'))).toBe(true)
    expect(entries.some(e => e.name.endsWith('/manifest.json'))).toBe(true)

    // 6. Disable debug mode
    const dbgDisable = await request(app)
      .post(`/api/diagnostics/vms/${SAMPLE_VM.vmId}/debug-mode`)
      .send({ enabled: false })
    expect(dbgDisable.status).toBe(200)
    expect(dbgDisable.body.enabled).toBe(false)

    svc.dispose()
  })
})
