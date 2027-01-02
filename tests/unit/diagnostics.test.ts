import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import * as zlib from 'zlib'
import { execFileSync } from 'child_process'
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
import {
  analyzeGpuBottlenecks,
  buildGpuBottleneckCheck,
  GPU_FRAME_BUDGET_MS,
  synthesizeGpuBottleneckFromChecks
} from '@services/diagnostics/GpuBottleneckProfiler'
import { EMBEDDED_LINUX_GUEST_DIAG_SH, EMBEDDED_WINDOWS_GUEST_DIAG_PS1 } from '@services/diagnostics/guestDiagScripts'
import { SummaryRenderer } from '@services/diagnostics/SummaryRenderer'
import { collectL1Host } from '@services/diagnostics/collectors/L1HostCollector'
import { collectL2Vmm, parseHau0Header } from '@services/diagnostics/collectors/L2VmmCollector'
import { collectL4InfiniGpu } from '@services/diagnostics/collectors/L4InfiniGpuCollector'
import { collectL5Guest } from '@services/diagnostics/collectors/L5GuestCollector'
import { analyzePngFrameLumaZeroPii, collectL6ControlPlane } from '@services/diagnostics/collectors/L6ControlPlaneCollector'
import {
  collectL3Helios,
  HELIOS_SHM_MAGIC_U32,
  HPRS_PERSISTENT_DESKTOP_SURFACE_ID,
  HSB_DEFAULT_BASE,
  HSB_OFF_KMD_ACTIVE_PRESENT_ID,
  HSB_OFF_KMD_ACTIVE_PRIMARY_SURFACE_ID,
  HSB_OFF_KMD_FENCE_COMPLETED,
  HSB_OFF_KMD_FENCE_NODE1_COMPLETED,
  HSB_OFF_KMD_IRQ_ARMED,
  HSB_OFF_KMD_VSYNC_SEQ,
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
  SB_OFF_STATUS_BLOCK_OFFSET,
  SYNC_SLOT_KMD_START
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

describe('SummaryRenderer (English Executive Report)', () => {
  test('renders Issues Found at top & bottom with exact layer table counts', () => {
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
          title: 'virtio-vsock stuck at 0x0B',
          summary: 'HyperBus failed to initialize.',
          affectedLayers: ['L2', 'L5'],
          checkIds: ['L2-VSOCK-01'],
          evidence: { vsock_status_hex: '0x0B' },
          recommendedAction: 'Start VirtioSocketWSP.',
          suppressedCascadeIds: ['L5-HB-01']
        }
      ],
      standaloneFindings: [],
      layers,
      canaryGate: { passed: true, hitsCount: 0, checkedBytes: 4096, categoriesScanned: 8, categoriesHit: [] }
    })

    const topIdx = md.indexOf('## Issues Found (Ordered by Root Cause)')
    const tableIdx = md.indexOf('## Layer Summary (L1..L6)')
    const bottomIdx = md.indexOf('## Final Summary — Issues Found')

    expect(topIdx).toBeGreaterThan(-1)
    expect(tableIdx).toBeGreaterThan(topIdx)
    expect(bottomIdx).toBeGreaterThan(tableIdx)
    expect(md).toContain('# Infinibay — Zero-PII Diagnostic Report (`vm-01` @ `node-01`)')
    expect(md).toContain('> **OVERALL STATUS: FAIL — 1 CRITICAL · 0 WARNINGS · 6 OK**')
    expect(md).toContain('**Technical Profile (Anonymized):**')
    expect(md).toContain('- **Summary:** HyperBus failed to initialize.')
    expect(md).toContain('- **Affected layers:** `L2`, `L5` (`L2-VSOCK-01`) *(suppressed cascades: `L5-HB-01`)*')
    expect(md).toContain('- **Technical evidence (Zero-PII):**')
    expect(md).toContain('- **Recommended action:** Start VirtioSocketWSP.')
    expect(md).toContain('| Layer | Domain | Total | OK | Warnings | Critical | Skipped | Status |')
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

describe('Phase 2 & Phase 3 Diagnostics (Netns Orphan, Client Snapshot, Offline Guest Merge, Debug Persistence/Reaper, diag-verify CLI)', () => {
  const mockMachineRecord = {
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
  }

  test('L1-NET-01 flags FAIL when fresh daemon-meta.json has diverging netns_inode/pidns_inode (service:backend orphan) and emits L1-OS-02/L1-OS-04', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'infinibay-l1-netns-'))
    const infiniMetaPath = path.join(tmpDir, 'infinigpu-meta.json')
    const heliosMetaPath = path.join(tmpDir, 'helios-meta.json')
    const prevInfiniPath = process.env.INFINIGPU_DAEMON_META_PATH
    const prevHeliosPath = process.env.HELIOS_DAEMON_META_PATH

    try {
      const nowSec = Math.floor(Date.now() / 1000)
      fs.writeFileSync(
        infiniMetaPath,
        JSON.stringify({
          netns_inode: 9999999991,
          pidns_inode: 9999999992,
          ts_unix: nowSec,
          fd_count: 42,
          proto_ver: 2
        })
      )
      fs.writeFileSync(
        heliosMetaPath,
        JSON.stringify({
          netns_inode: 9999999993,
          pidns_inode: 9999999994,
          ts_unix: nowSec,
          fd_count: 30,
          proto_ver: 1
        })
      )
      process.env.INFINIGPU_DAEMON_META_PATH = infiniMetaPath
      process.env.HELIOS_DAEMON_META_PATH = heliosMetaPath

      const checks = await collectL1Host(SAMPLE_VM)
      const netCheck = checks.find(c => c.id === 'L1-NET-01')
      const osCapsCheck = checks.find(c => c.id === 'L1-OS-02')
      const fdCheck = checks.find(c => c.id === 'L1-OS-04')

      expect(netCheck).toBeDefined()
      expect(netCheck?.status).toBe('fail')
      expect(netCheck?.evidence.netns_match_infinigpu).toBe(false)
      expect(netCheck?.evidence.pidns_match_infinigpu).toBe(false)
      expect(netCheck?.evidence.netns_match_helios).toBe(false)
      expect(netCheck?.evidence.infinigpu_fd_count).toBe(42)
      expect(netCheck?.evidence.infinigpu_proto_ver).toBe(2)

      expect(osCapsCheck).toBeDefined()
      expect(typeof osCapsCheck?.evidence.cap_sys_nice).toBe('boolean')
      expect(typeof osCapsCheck?.evidence.vm_max_map_count).toBe('number')

      expect(fdCheck).toBeDefined()
      expect(Number(fdCheck?.evidence.open_fd_count)).toBeGreaterThan(0)
    } finally {
      if (prevInfiniPath === undefined) delete process.env.INFINIGPU_DAEMON_META_PATH
      else process.env.INFINIGPU_DAEMON_META_PATH = prevInfiniPath
      if (prevHeliosPath === undefined) delete process.env.HELIOS_DAEMON_META_PATH
      else process.env.HELIOS_DAEMON_META_PATH = prevHeliosPath
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  test('L2 parseHau0Header and L2-HDA-01 distinguish real playback overrun from idle no-consumer (pbReadPos === 0)', async () => {
    const hdr = Buffer.alloc(0x160, 0)
    hdr.writeUInt32LE(0x48415530, 0x00) // "HAU0"
    hdr.writeUInt32LE(1, 0x04) // version 1
    hdr.writeUInt32LE(3, 0x08) // playback + capture active
    hdr.writeUInt32LE(48000, 0x10)
    hdr.writeUInt32LE(2, 0x14)
    hdr.writeBigUInt64LE(BigInt(0x20000), 0x28)
    hdr.writeBigUInt64LE(BigInt(0x25000), 0x40) // write_pos
    hdr.writeBigUInt64LE(BigInt(0x1000), 0x80) // read_pos -> buffered 0x24000 > 0x20000 (overrun!)
    hdr.writeUInt32LE(48000, 0xc0)
    hdr.writeUInt32LE(1, 0xc4)
    hdr.writeBigUInt64LE(BigInt(0x20000), 0xd8)
    hdr.writeBigUInt64LE(BigInt(4096), 0x100)
    hdr.writeBigUInt64LE(BigInt(4096), 0x140)

    const parsed = parseHau0Header(hdr)
    expect(parsed.magicOk).toBe(true)
    expect(parsed.pbSampleRate).toBe(48000)
    expect(parsed.pbChannels).toBe(2)
    expect(parsed.pbIdleNoConsumer).toBe(false)
    expect(parsed.pbOverrun).toBe(true)
    expect(parsed.capSampleRate).toBe(48000)
    expect(parsed.capChannels).toBe(1)
    expect(parsed.capOverrun).toBe(false)
    expect(parsed.shutdownFlag).toBe(false)

    // When no InfiniGPU viewer has ever attached (pbReadPos === 0 && pbWritePos > pbRingSize),
    // pbOverrun MUST be false, pbIdleNoConsumer MUST be true, and L2-HDA-01 MUST return PASS.
    const idleHdr = Buffer.from(hdr)
    idleHdr.writeBigUInt64LE(BigInt(0), 0x80) // pbReadPos = 0
    const idleParsed = parseHau0Header(idleHdr)
    expect(idleParsed.magicOk).toBe(true)
    expect(idleParsed.pbIdleNoConsumer).toBe(true)
    expect(idleParsed.pbOverrun).toBe(false)

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'infinibay-l2-hau0-'))
    const prevFbDir = process.env.INFINIBAY_HYPERION_FB_DIR
    try {
      fs.writeFileSync(path.join(tmpDir, `hyperion-audio-${SAMPLE_VM.vmId}`), idleHdr)
      process.env.INFINIBAY_HYPERION_FB_DIR = tmpDir
      const checks = await collectL2Vmm(SAMPLE_VM)
      const hdaCheck = checks.find(c => c.id === 'L2-HDA-01')
      expect(hdaCheck).toBeDefined()
      expect(hdaCheck?.status).toBe('pass')
      expect(hdaCheck?.evidence.pb_idle_no_consumer).toBe(true)
      expect(hdaCheck?.evidence.pb_overrun).toBe(false)
    } finally {
      if (prevFbDir === undefined) delete process.env.INFINIBAY_HYPERION_FB_DIR
      else process.env.INFINIBAY_HYPERION_FB_DIR = prevFbDir
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  test('L4-CLI-01 treats OpenH264 default (hwdec_active=false) as PASS while warning on non-openh264 software fallback', async () => {
    const baseSnapshot = {
      client_type: 'gpui',
      client_os: 'linux',
      client_version: '0.4.2',
      protocol_version: 1,
      decoder_backend: 'openh264',
      hwdec_active: false,
      cuvid_pipe_enabled: false,
      rtt_p50_ms: 4.0,
      rtt_p95_ms: 12.0,
      jitter_ms: 1.0,
      decode_p95_ms: 5.2,
      trapped_frames: 0,
      p_frame_drops: 0,
      pacer_wired: true,
      audio_underruns: 0,
      fps: 60,
      usb_err: 0
    }

    const openh264Checks = await collectL4InfiniGpu(SAMPLE_VM, {
      includeHeadlessProbe: false,
      includeActiveProbes: false,
      clientSnapshot: {
        vmId: SAMPLE_VM.vmId,
        snapshot: baseSnapshot,
        uploadedAtIso: new Date().toISOString(),
        expiresAtMs: Date.now() + 600_000,
        expiresAtIso: new Date(Date.now() + 600_000).toISOString()
      }
    })
    const openh264Cli = openh264Checks.find(c => c.id === 'L4-CLI-01')
    expect(openh264Cli).toBeDefined()
    expect(openh264Cli?.status).toBe('pass')
    expect(openh264Cli?.evidence.decoder_backend).toBe('openh264')
    expect(openh264Cli?.evidence.hwdec_active).toBe(false)

    // Non-openh264 with hwdec_active=false should still warn
    const swChecks = await collectL4InfiniGpu(SAMPLE_VM, {
      includeHeadlessProbe: false,
      includeActiveProbes: false,
      clientSnapshot: {
        vmId: SAMPLE_VM.vmId,
        snapshot: { ...baseSnapshot, decoder_backend: 'ffmpeg_sw', hwdec_active: false },
        uploadedAtIso: new Date().toISOString(),
        expiresAtMs: Date.now() + 600_000,
        expiresAtIso: new Date(Date.now() + 600_000).toISOString()
      }
    })
    const swCli = swChecks.find(c => c.id === 'L4-CLI-01')
    expect(swCli).toBeDefined()
    expect(swCli?.status).toBe('warn')
  })

  test('POST /vms/:id/client-snapshot validates allowlist and merges telemetry into L4-CLI-01 on run', async () => {
    const svc = new DiagnosticBundleService({
      minRunIntervalMs: 0,
      disableDebugStatePersistence: true,
      collectors: {
        L1: makePassCollector('L1', 'L1-OS-01'),
        L2: makePassCollector('L2', 'L2-VMM-01'),
        L3: makePassCollector('L3', 'L3-HOST-01'),
        L4: async (vm, opts) => {
          const all = await collectL4InfiniGpu(vm, { ...opts, includeHeadlessProbe: false, includeActiveProbes: false })
          return all.filter(c => c.id === 'L4-CLI-01')
        },
        L5: makePassCollector('L5', 'L5-HB-01'),
        L6: makePassCollector('L6', 'L6-DB-01')
      }
    })

    ;(verifyRequestAuth as jest.Mock).mockResolvedValue({ user: { id: 'admin-1' } })
    ;(prisma.machine.findFirst as jest.Mock).mockResolvedValue(mockMachineRecord)

    const app = express()
    app.use(express.json())
    app.use('/api/diagnostics', createDiagnosticsRouter(() => svc))

    // Reject unknown field (strict allowlist)
    const badRes = await request(app)
      .post(`/api/diagnostics/vms/${SAMPLE_VM.vmId}/client-snapshot`)
      .send({ client_type: 'gpui', evil_extra_field: 'nope' })
    expect(badRes.status).toBe(400)

    // Accept valid Zero-PII client telemetry
    const okRes = await request(app)
      .post(`/api/diagnostics/vms/${SAMPLE_VM.vmId}/client-snapshot`)
      .send({
        client_type: 'gpui',
        client_os: 'linux',
        client_version: '0.4.2',
        protocol_version: 1,
        decoder_backend: 'nvdec',
        hwdec_active: true,
        cuvid_pipe_enabled: true,
        rtt_p50_ms: 4.2,
        rtt_p95_ms: 9.8,
        jitter_ms: 1.1,
        decode_p95_ms: 3.4,
        trapped_frames: 0,
        p_frame_drops: 0,
        pacer_wired: true,
        audio_underruns: 0,
        fps: 60,
        usb_err: 0
      })
    expect(okRes.status).toBe(200)
    expect(okRes.body.accepted).toBe(true)
    expect(typeof okRes.body.expiresAt).toBe('string')

    // Run diagnostics and confirm L4-CLI-01 merged + clientSnapshotPresent === true
    const runRes = await request(app)
      .post(`/api/diagnostics/vms/${SAMPLE_VM.vmId}/run`)
      .send({ includeHeadlessProbe: false, includeActiveProbes: false })
    expect(runRes.status).toBe(200)
    expect(runRes.body.clientSnapshotPresent).toBe(true)
    expect(runRes.body.offlineGuestDiagPresent).toBe(false)

    const l4Layer = (runRes.body.layers as LayerReport[]).find(l => l.layer === 'L4')
    const cliCheck = l4Layer?.checks.find(c => c.id === 'L4-CLI-01')
    expect(cliCheck).toBeDefined()
    expect(cliCheck?.status).toBe('pass')
    expect(cliCheck?.evidence.client_snapshot_present).toBe(true)
    expect(cliCheck?.evidence.decoder_backend).toBe('nvdec')
    expect(cliCheck?.evidence.fps).toBe(60)

    svc.dispose()
  })

  test('POST /vms/:id/offline-guest-diag merges clean report into L5-OFFLINE-01 + RC-01, and blocks planted PII with fail-closed 422', async () => {
    const svc = new DiagnosticBundleService({
      minRunIntervalMs: 0,
      disableDebugStatePersistence: true,
      collectors: {
        L1: makePassCollector('L1', 'L1-OS-01'),
        L2: makePassCollector('L2', 'L2-VMM-01'),
        L3: makePassCollector('L3', 'L3-HOST-01'),
        L4: makePassCollector('L4', 'L4-HOST-01'),
        L5: async (vm, opts) => {
          const all = await collectL5Guest(vm, { ...opts, includeGuestProbe: false })
          return all.filter(c => c.id === 'L5-OFFLINE-01')
        },
        L6: makePassCollector('L6', 'L6-DB-01')
      }
    })

    ;(verifyRequestAuth as jest.Mock).mockResolvedValue({ user: { id: 'admin-1' } })
    ;(prisma.machine.findFirst as jest.Mock).mockResolvedValue(mockMachineRecord)

    const app = express()
    app.use(express.json())
    app.use('/api/diagnostics', createDiagnosticsRouter(() => svc))

    // 1. Fail-closed 422 when PII (email + Windows user path) is planted inside uploaded JSON!
    const piiRes = await request(app)
      .post(`/api/diagnostics/vms/${SAMPLE_VM.vmId}/offline-guest-diag`)
      .send({
        os: 'windows',
        checks: {
          viosock_pnp_err: 0,
          wsp_service_state: 'running',
          leaked_note: 'user alice.leaked@secret-corp.example at C:\\Users\\AliceSecret\\Desktop'
        }
      })
    expect(piiRes.status).toBe(422)
    expect(piiRes.body.code).toBe('DIAGNOSTIC_SANITIZATION_GATE_BLOCKED')
    expect(piiRes.body.canaryGate.passed).toBe(false)
    expect(piiRes.body.canaryGate.categoriesHit).toEqual(expect.arrayContaining(['email', 'home_user_path']))
    expect(JSON.stringify(piiRes.body)).not.toContain('alice.leaked@secret-corp.example')

    // 2. Clean Tier 3 Windows offline report with viosock PnP error 10 + stopped VirtioSocketWSP
    const uploadRes = await request(app)
      .post(`/api/diagnostics/vms/${SAMPLE_VM.vmId}/offline-guest-diag`)
      .send({
        schema_version: 'infinibay.guest-diag.v1',
        os: 'windows',
        os_version: '10.0.22631',
        checks: {
          viosock_pnp_err: 10,
          wsp_service_state: 'stopped',
          infiniservice_depends_on_wsp: false,
          helios_shm_driver: 'helios_shm.sys',
          helios_vga_hz: 60,
          khronos_reg_ok: true,
          dxvk_present: true,
          hvci_enabled: false
        }
      })
    expect(uploadRes.status).toBe(200)
    expect(uploadRes.body.accepted).toBe(true)
    expect(uploadRes.body.os).toBe('windows')
    expect(uploadRes.body.checksMergedCount).toBe(8)
    expect(uploadRes.body.canaryGate.passed).toBe(true)

    // 3. Run diagnostics and verify Layer 5 merge + RC-01 correlation
    const runRes = await request(app)
      .post(`/api/diagnostics/vms/${SAMPLE_VM.vmId}/run`)
      .send({ includeHeadlessProbe: false, includeActiveProbes: false })
    expect(runRes.status).toBe(200)
    expect(runRes.body.offlineGuestDiagPresent).toBe(true)

    const l5Layer = (runRes.body.layers as LayerReport[]).find(l => l.layer === 'L5')
    const offlineCheck = l5Layer?.checks.find(c => c.id === 'L5-OFFLINE-01')
    expect(offlineCheck).toBeDefined()
    expect(offlineCheck?.status).toBe('fail')
    expect(offlineCheck?.evidence.viosock_pnp_err).toBe(10)
    expect(offlineCheck?.evidence.wsp_service_state).toBe('stopped')
    expect(offlineCheck?.evidence.infiniservice_depends_on_wsp).toBe(false)
    expect(offlineCheck?.evidence.helios_shm_driver).toBe('helios_shm.sys')
    expect(offlineCheck?.evidence.helios_vga_hz).toBe(60)
    expect(offlineCheck?.evidence.khronos_reg_ok).toBe(true)
    expect(offlineCheck?.evidence.dxvk_present).toBe(true)
    expect(offlineCheck?.evidence.hvci_enabled).toBe(false)

    expect((runRes.body.rootCauses as Array<{ id: string }>).map(r => r.id)).toContain('RC-01')

    svc.dispose()
  })

  test('Debug Mode persists zero-PII state to disk, reloads on restart, and reaper sends enabled:false on expiry', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'infinibay-dbg-state-'))
    const stateFile = path.join(tmpDir, 'debug-mode-state.json')
    const notifications: Array<{ vmId: string; enabled: boolean; ttlSec: number }> = []
    const mockNotify = async (vmId: string, enabled: boolean, ttlSec: number) => {
      notifications.push({ vmId, enabled, ttlSec })
      return { hyperion: 'ok' as const, heliosHost: 'ok' as const, infiniGpuHost: 'ok' as const }
    }

    try {
      const svc1 = new DiagnosticBundleService({
        debugStateFilePath: stateFile,
        notifyDebugTargets: mockNotify
      })
      const enabledState = await svc1.setDebugMode(SAMPLE_VM.vmId, true, 15)
      expect(enabledState.enabled).toBe(true)
      expect(fs.existsSync(stateFile)).toBe(true)

      const rawDisk = JSON.parse(fs.readFileSync(stateFile, 'utf8')) as Array<Record<string, unknown>>
      expect(rawDisk).toHaveLength(1)
      expect(Object.keys(rawDisk[0]).sort()).toEqual(['enabledAtMs', 'expiresAtMs', 'ttlMinutes', 'vmId'])
      expect(rawDisk[0].vmId).toBe(SAMPLE_VM.vmId)
      svc1.dispose()

      // Reload into a fresh service instance (simulating backend restart)
      const svc2 = new DiagnosticBundleService({
        debugStateFilePath: stateFile,
        notifyDebugTargets: mockNotify
      })
      const reloaded = svc2.getDebugMode(SAMPLE_VM.vmId)
      expect(reloaded.enabled).toBe(true)
      expect(reloaded.ttlMinutes).toBe(15)
      expect(reloaded.remainingSeconds).toBeGreaterThan(0)
      svc2.dispose()

      // Write an expired entry to disk, reload -> should auto-reap & send enabled: false!
      const pastMs = Date.now() - 5_000
      fs.writeFileSync(
        stateFile,
        JSON.stringify([
          {
            vmId: SAMPLE_VM.vmId,
            enabledAtMs: pastMs - 300_000,
            expiresAtMs: pastMs,
            ttlMinutes: 5
          }
        ])
      )
      notifications.length = 0

      // Also test live reaper via a fresh instance with an already-expired internal entry
      const svc3 = new DiagnosticBundleService({
        debugStateFilePath: stateFile,
        notifyDebugTargets: mockNotify
      })
      // Allow startup async disable notification to flush
      await new Promise(resolve => setTimeout(resolve, 20))
      expect(svc3.getDebugMode(SAMPLE_VM.vmId).enabled).toBe(false)
      expect(notifications.some(n => n.vmId === SAMPLE_VM.vmId && n.enabled === false && n.ttlSec === 0)).toBe(true)

      // Test active reaper directly on an expired entry
      notifications.length = 0
      await svc3.setDebugMode('vm-reap-test', true, 5)
      const internalMap = (svc3 as unknown as { debugModes: Map<string, { expiresAtMs: number; expiresMonoMs: number }> }).debugModes
      const entry = internalMap.get('vm-reap-test')
      expect(entry).toBeDefined()
      entry!.expiresAtMs = Date.now() - 1000
      entry!.expiresMonoMs = 0

      const reaped = await svc3.reapExpiredDebugModes()
      expect(reaped).toEqual(['vm-reap-test'])
      expect(notifications.some(n => n.vmId === 'vm-reap-test' && n.enabled === false)).toBe(true)
      expect(svc3.getDebugMode('vm-reap-test').enabled).toBe(false)

      svc3.dispose()
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  test('scripts/diag-verify CLI passes valid .tar.gz bundle and rejects PII-tainted bundle', async () => {
    const cliCandidates = [
      path.resolve(__dirname, '../../../scripts/diag-verify'),
      '/workspace/scripts/diag-verify',
      '/opt/infinibay/scripts/diag-verify'
    ]
    const cliPath = cliCandidates.find(p => fs.existsSync(p)) ?? null

    const svc = new DiagnosticBundleService({
      minRunIntervalMs: 0,
      disableDebugStatePersistence: true,
      collectors: {
        L1: makePassCollector('L1', 'L1-OS-01'),
        L2: makePassCollector('L2', 'L2-VMM-01'),
        L3: makePassCollector('L3', 'L3-HOST-01'),
        L4: makePassCollector('L4', 'L4-HOST-01'),
        L5: makePassCollector('L5', 'L5-HB-01'),
        L6: makePassCollector('L6', 'L6-DB-01')
      }
    })

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'infinibay-diag-cli-'))
    try {
      const result = await svc.runDiagnostics(SAMPLE_VM, 'admin-1')
      const cached = svc.getCachedBundle(result.bundleId)
      expect(cached).not.toBeNull()

      // Verify manifest SHA-256 of every file inside the .tar.gz archive
      const entries = listTarGzEntries(cached!.archiveBuffer)
      const manifestEntry = entries.find(e => e.name.endsWith('/manifest.json'))
      expect(manifestEntry).toBeDefined()
      const manifest = JSON.parse(manifestEntry!.content.toString('utf8')) as {
        files: Array<{ path: string; bytes: number; sha256: string }>
      }
      expect(manifest.files.length).toBeGreaterThanOrEqual(8)
      for (const mf of manifest.files) {
        const tarEntry = entries.find(e => e.name.endsWith(`/${mf.path}`))
        expect(tarEntry).toBeDefined()
        expect(tarEntry!.checksumValid).toBe(true)
        expect(tarEntry!.content.length).toBe(mf.bytes)
        const digest = require('crypto').createHash('sha256').update(tarEntry!.content).digest('hex')
        expect(digest).toBe(mf.sha256)
      }

      if (cliPath) {
        const cleanBundlePath = path.join(tmpDir, 'clean-bundle.tar.gz')
        fs.writeFileSync(cleanBundlePath, cached!.archiveBuffer)

        const outJson = execFileSync(process.execPath, [cliPath, '--json', cleanBundlePath], {
          encoding: 'utf8'
        })
        const parsedOut = JSON.parse(outJson) as { passed: boolean; piiHits: unknown[]; entriesCount: number }
        expect(parsedOut.passed).toBe(true)
        expect(parsedOut.piiHits).toEqual([])
        expect(parsedOut.entriesCount).toBeGreaterThanOrEqual(9)

        // Build a tainted .tar.gz containing an email leak & verify CLI exits non-zero
        const taintedSummary = '# Report\nLeaked: leaked.user@example.org\n'
        const taintedManifest = JSON.stringify({
          schema_version: 'infinibay.diag.manifest.v1',
          files: [
            {
              path: 'summary.md',
              bytes: Buffer.byteLength(taintedSummary, 'utf8'),
              sha256: require('crypto').createHash('sha256').update(taintedSummary).digest('hex')
            }
          ]
        })
        const taintedGz = buildTarGzArchive(
          [
            { path: 'summary.md', content: taintedSummary },
            { path: 'manifest.json', content: taintedManifest }
          ],
          { rootPrefix: 'infinibay-tainted' }
        )
        const taintedPath = path.join(tmpDir, 'tainted-bundle.tar.gz')
        fs.writeFileSync(taintedPath, taintedGz)

        let failedExitCode = 0
        let failStdout = ''
        try {
          execFileSync(process.execPath, [cliPath, '--json', taintedPath], { encoding: 'utf8' })
        } catch (err) {
          const e = err as { status?: number; stdout?: string }
          failedExitCode = e.status ?? 0
          failStdout = e.stdout ?? ''
        }
        expect(failedExitCode).toBe(1)
        const parsedFail = JSON.parse(failStdout) as { passed: boolean; piiHits: Array<{ categories: string[] }> }
        expect(parsedFail.passed).toBe(false)
        expect(parsedFail.piiHits[0].categories).toContain('email')
      }
    } finally {
      svc.dispose()
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  test('1-click Run & Auto-Upload (HyperBus offline -> console_one_liner -> guest-script -> single-use offline-upload -> status -> replay 410 -> PII 422)', async () => {
    const svc = new DiagnosticBundleService({
      minRunIntervalMs: 0,
      disableDebugStatePersistence: true,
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
    ;(prisma.machine.findFirst as jest.Mock).mockResolvedValue(mockMachineRecord)

    const offlineWatcher = {
      isVmConnected: jest.fn().mockReturnValue(false),
      sendMaintenancePowerShellScript: jest.fn(),
      sendUnsafeCommand: jest.fn()
    }

    const app = express()
    app.use(express.json())
    app.use('/api/diagnostics', createDiagnosticsRouter(() => svc, { watcherProvider: () => offlineWatcher }))

    try {
      // 1. Status starts absent
      const statusBefore = await request(app).get(`/api/diagnostics/vms/${SAMPLE_VM.vmId}/offline-guest-diag/status`)
      expect(statusBefore.status).toBe(200)
      expect(statusBefore.body).toEqual({
        present: false,
        os: null,
        receivedAt: null,
        expiresAt: null
      })

      // 2. POST /vms/:id/run-guest-diag with HyperBus offline returns console_one_liner + single-use token
      const runGuestRes = await request(app)
        .post(`/api/diagnostics/vms/${SAMPLE_VM.vmId}/run-guest-diag`)
        .set('Origin', 'https://infinibay.local:8443')
        .send({})

      expect(runGuestRes.status).toBe(200)
      expect(runGuestRes.body.mode).toBe('console_one_liner')
      expect(runGuestRes.body.reason).toContain('HyperBus')
      expect(typeof runGuestRes.body.expiresAt).toBe('string')
      expect(runGuestRes.body.oneLinerWin).toContain('https://infinibay.local:8443/api/diagnostics/guest-script/windows?token=')
      expect(runGuestRes.body.oneLinerWin).toContain('https://infinibay.local:8443/api/diagnostics/offline-upload/')
      expect(runGuestRes.body.oneLinerLinux).toContain('https://infinibay.local:8443/api/diagnostics/guest-script/linux?token=')
      expect(runGuestRes.body.oneLinerLinux).toContain('https://infinibay.local:8443/api/diagnostics/offline-upload/')

      const tokenMatch = String(runGuestRes.body.oneLinerWin).match(/offline-upload\/([a-f0-9]{64})/)
      expect(tokenMatch).not.toBeNull()
      const uploadToken = tokenMatch![1]

      // 3. Unauthenticated guest fetches PowerShell & Linux scripts using the single-use ?token=
      ;(verifyRequestAuth as jest.Mock).mockReset()
      ;(verifyRequestAuth as jest.Mock).mockResolvedValue({ user: null })
      const psScriptRes = await request(app).get(`/api/diagnostics/guest-script/windows?token=${uploadToken}`)
      expect(psScriptRes.status).toBe(200)
      expect(psScriptRes.headers['content-type']).toContain('text/plain')
      expect(psScriptRes.headers['cache-control']).toBe('no-store')
      expect(psScriptRes.text).toContain('infinibay.guest-diag.v1')
      expect(psScriptRes.text).toContain('Scrub-DiagText')

      const shScriptRes = await request(app).get(`/api/diagnostics/guest-script/linux?token=${uploadToken}`)
      expect(shScriptRes.status).toBe(200)
      expect(shScriptRes.text).toContain('#!/usr/bin/env bash')
      expect(shScriptRes.text).toContain('infinibay.guest-diag.v1')
      // Tokenized script fetches must NOT require session JWT auth
      expect(verifyRequestAuth).not.toHaveBeenCalled()

      // Invalid token without auth must be rejected with 401
      const badScriptRes = await request(app).get('/api/diagnostics/guest-script/windows?token=deadbeef')
      expect(badScriptRes.status).toBe(401)

      // 4. POST /offline-upload/:token with planted PII is blocked fail-closed with 422 (and does NOT leak secret)
      const piiUploadRes = await request(app)
        .post(`/api/diagnostics/offline-upload/${uploadToken}`)
        .send({
          schema_version: 'infinibay.guest-diag.v1',
          os: 'windows',
          checks: {
            viosock_pnp_err: 0,
            wsp_service_state: 'running',
            leaked_field: 'contact bob.secret@corp.example at C:\\Users\\BobSecret\\Desktop'
          }
        })
      expect(piiUploadRes.status).toBe(422)
      expect(piiUploadRes.body.code).toBe('DIAGNOSTIC_SANITIZATION_GATE_BLOCKED')
      expect(piiUploadRes.body.canaryGate.passed).toBe(false)
      expect(piiUploadRes.body.canaryGate.categoriesHit).toEqual(expect.arrayContaining(['email', 'home_user_path']))
      expect(JSON.stringify(piiUploadRes.body)).not.toContain('bob.secret@corp.example')

      // 5. POST /offline-upload/:token with clean Zero-PII JSON succeeds and consumes token
      const cleanUploadRes = await request(app)
        .post(`/api/diagnostics/offline-upload/${uploadToken}`)
        .send({
          schema_version: 'infinibay.guest-diag.v1',
          os: 'windows',
          os_version: '10.0.22631',
          checks: {
            viosock_pnp_err: 10,
            wsp_service_state: 'stopped',
            infiniservice_state: 'stopped',
            infiniservice_depends_on_wsp: false,
            helios_shm_driver: 'helios_shm.sys',
            khronos_reg_ok: true
          }
        })
      expect(cleanUploadRes.status).toBe(200)
      expect(cleanUploadRes.body.accepted).toBe(true)
      expect(cleanUploadRes.body.os).toBe('windows')
      expect(cleanUploadRes.body.checksMergedCount).toBe(6)
      expect(typeof cleanUploadRes.body.expiresAt).toBe('string')

      // 6. GET /vms/:id/offline-guest-diag/status now returns present: true
      ;(verifyRequestAuth as jest.Mock).mockResolvedValue({ user: { id: 'admin-1' } })
      const statusAfter = await request(app).get(`/api/diagnostics/vms/${SAMPLE_VM.vmId}/offline-guest-diag/status`)
      expect(statusAfter.status).toBe(200)
      expect(statusAfter.body.present).toBe(true)
      expect(statusAfter.body.os).toBe('windows')
      expect(typeof statusAfter.body.receivedAt).toBe('string')
      expect(typeof statusAfter.body.expiresAt).toBe('string')

      // 7. Replaying the consumed single-use token returns 410 Gone (and unknown token returns 404)
      const replayRes = await request(app)
        .post(`/api/diagnostics/offline-upload/${uploadToken}`)
        .send({ os: 'windows', checks: { viosock_pnp_err: 0 } })
      expect([404, 410]).toContain(replayRes.status)
      expect(replayRes.status).toBe(410)

      const unknownRes = await request(app)
        .post(`/api/diagnostics/offline-upload/${'a'.repeat(64)}`)
        .send({ os: 'windows', checks: { viosock_pnp_err: 0 } })
      expect(unknownRes.status).toBe(404)
    } finally {
      svc.dispose()
    }
  })

  test('1-click Run & Auto-Upload (HyperBus connected -> auto_executed + fail-closed 422 on Canary breach)', async () => {
    const svc = new DiagnosticBundleService({
      minRunIntervalMs: 0,
      disableDebugStatePersistence: true,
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
    ;(prisma.machine.findFirst as jest.Mock).mockResolvedValue(mockMachineRecord)

    const connectedWatcher = {
      isVmConnected: jest.fn().mockReturnValue(true),
      sendMaintenancePowerShellScript: jest.fn().mockResolvedValue({
        success: true,
        stdout: JSON.stringify({
          schema_version: 'infinibay.guest-diag.v1',
          os: 'windows',
          os_version: '10.0.22631',
          checks: {
            viosock_pnp_err: 0,
            wsp_service_state: 'running',
            infiniservice_state: 'running',
            helios_shm_driver: 'helios_shm.sys',
            khronos_reg_ok: true
          }
        })
      }),
      sendUnsafeCommand: jest.fn()
    }

    const app = express()
    app.use(express.json())
    app.use('/api/diagnostics', createDiagnosticsRouter(() => svc, { watcherProvider: () => connectedWatcher }))

    try {
      const autoRes = await request(app)
        .post(`/api/diagnostics/vms/${SAMPLE_VM.vmId}/run-guest-diag`)
        .send({})

      expect(autoRes.status).toBe(200)
      expect(autoRes.body.mode).toBe('auto_executed')
      expect(autoRes.body.accepted).toBe(true)
      expect(autoRes.body.os).toBe('windows')
      expect(autoRes.body.checksMergedCount).toBe(5)
      expect(autoRes.body.canaryGate.passed).toBe(true)
      expect(connectedWatcher.sendMaintenancePowerShellScript).toHaveBeenCalledTimes(1)

      // Fail-closed 422 if guest stdout contains leaked PII
      connectedWatcher.sendMaintenancePowerShellScript.mockResolvedValueOnce({
        success: true,
        stdout: JSON.stringify({
          os: 'windows',
          checks: {
            wsp_service_state: 'running',
            leaked: 'alice.leaked@corp.example'
          }
        })
      })
      const blockedRes = await request(app)
        .post(`/api/diagnostics/vms/${SAMPLE_VM.vmId}/run-guest-diag`)
        .send({})
      expect(blockedRes.status).toBe(422)
      expect(blockedRes.body.code).toBe('DIAGNOSTIC_SANITIZATION_GATE_BLOCKED')
    } finally {
      svc.dispose()
    }
  })

  test('L5-AGT-01 normalizes Windows Get-Service PascalCase integer statuses (4=running) and Linux systemctl JSON', async () => {
    const winWatcher: any = {
      isVmConnected: () => true,
      getConnectionDetails: () => ({ errorCount: 0, lastMessageTime: new Date() }),
      getKeepAliveMetrics: () => ({ averageRtt: 3 }),
      getVmClockOffset: () => 0,
      getWindowGeometry: () => ({
        snapshot: { reliable: true, source: 'win32', screenWidth: 1920, screenHeight: 1080, rects: [], icons: {} },
        receivedAt: Date.now()
      }),
      sendSafeCommand: jest.fn().mockResolvedValue({
        success: true,
        data: [
          { Name: 'Infiniservice', DisplayName: 'Infiniservice', Status: 4, StartType: 2 },
          { Name: 'VirtioSocketWSP', DisplayName: 'VirtioSocketWSP', Status: 4, StartType: 2 },
          { Name: 'HeliosGuestAgent', DisplayName: 'HeliosGuestAgent', Status: 4, StartType: 2 }
        ]
      })
    }
    const winChecks = await collectL5Guest(SAMPLE_VM, { includeGuestProbe: true }, winWatcher)
    const agtWin = winChecks.find(c => c.id === 'L5-AGT-01')
    expect(agtWin?.status).toBe('pass')
    expect(agtWin?.evidence.infiniservice_state).toBe('running')
    expect(agtWin?.evidence.wsp_service_state).toBe('running')
    expect(agtWin?.evidence.helios_agent_state).toBe('running')
    expect(agtWin?.evidence.allowlisted_services_matched).toBe(3)

    const linuxWatcher: any = {
      isVmConnected: () => true,
      getConnectionDetails: () => ({ errorCount: 0, lastMessageTime: new Date() }),
      getKeepAliveMetrics: () => ({ averageRtt: 2 }),
      getVmClockOffset: () => 0,
      getWindowGeometry: () => null,
      sendSafeCommand: jest.fn().mockResolvedValue({
        success: true,
        data: [
          { unit: 'infiniservice.service', active: 'active', sub: 'running' },
          { unit: 'helios-guest-agent.service', active: 'active', sub: 'running' }
        ]
      })
    }
    const linuxChecks = await collectL5Guest(
      { ...SAMPLE_VM, os: 'fedora' },
      { includeGuestProbe: true },
      linuxWatcher
    )
    const agtLinux = linuxChecks.find(c => c.id === 'L5-AGT-01')
    expect(agtLinux?.status).toBe('pass')
    expect(agtLinux?.evidence.infiniservice_state).toBe('running')
    expect(agtLinux?.evidence.helios_agent_state).toBe('running')
  })

  test('L4-USB-01 passes on healthy mock USB 2.0 handshake and invokes --usb-probe --usb-slot 3; warns + correlates RC-09 on socket_missing', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'infinibay-l4-usb-'))
    const origDiagBin = process.env.INFINIGPU_DIAG_BIN
    const origDbusDir = process.env.INFINIGPU_DBUS_DIR
    const origHostUrl = process.env.INFINIGPU_HOST_HTTP_URL
    const origFetch = global.fetch

    try {
      // Mock infinigpu-host HTTP endpoints as healthy so RC-03 does not trigger
      global.fetch = jest.fn().mockResolvedValue({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ status: 'ok', gpus: 1, nvenc_available: true, proto_ver: 1, version: '0.1.0-dm' })
      }) as unknown as typeof fetch
      process.env.INFINIGPU_HOST_HTTP_URL = 'http://127.0.0.1:19444'

      // Case 1: Healthy USB sockets (0..3) + mock diag binary verifying --usb-probe --usb-slot 3
      const healthyDbusDir = path.join(tmpDir, 'dbus-ok')
      fs.mkdirSync(healthyDbusDir, { recursive: true })
      for (let slot = 0; slot < 4; slot++) {
        fs.writeFileSync(path.join(healthyDbusDir, `${SAMPLE_VM.vmId}-usb${slot}.sock`), '')
      }
      const okDiagScript = path.join(tmpDir, 'mock-diag-ok.sh')
      fs.writeFileSync(
        okDiagScript,
        `#!/bin/sh
if ! echo "$*" | grep -q -- "--usb-probe"; then echo '{"error":"missing_usb_probe_flag"}'; exit 2; fi
if ! echo "$*" | grep -q -- "--usb-slot 3"; then echo '{"error":"missing_usb_slot_3"}'; exit 2; fi
echo '{"status":"ok","exit_code":0,"protocol_version_client":1,"protocol_version_server":1,"auth_ok":true,"codec":"H264","width":1280,"height":720,"frames_received":8,"idr_frames":1,"has_sps_pps":true,"ping_rtt_ms":0.4,"avg_encode_us":500,"measured_fps":60,"input_probe_sent":true,"usb_probe_attempted":true,"usb_slot":3,"usb_attach_ok":true,"usb_attach_error":"none","usb_hello_ok":true,"usb_descriptor_ok":true,"usb_rtt_ms":1.25,"usb_detach_ok":true,"usb_failure_stage":"ok"}'
`,
        { mode: 0o755 }
      )
      process.env.INFINIGPU_DIAG_BIN = okDiagScript
      process.env.INFINIGPU_DBUS_DIR = healthyDbusDir

      const okChecks = await collectL4InfiniGpu(SAMPLE_VM, {
        includeHeadlessProbe: true,
        includeActiveProbes: false
      })
      const usbOk = okChecks.find(c => c.id === 'L4-USB-01')
      expect(usbOk).toBeDefined()
      expect(usbOk?.status).toBe('pass')
      expect(usbOk?.evidence.usb_sockets_present).toBe(true)
      expect(usbOk?.evidence.usb_socket_count).toBe(4)
      expect(usbOk?.evidence.usb_probe_attempted).toBe(true)
      expect(usbOk?.evidence.usb_slot).toBe(3)
      expect(usbOk?.evidence.usb_attach_ok).toBe(true)
      expect(usbOk?.evidence.usb_hello_ok).toBe(true)
      expect(usbOk?.evidence.usb_descriptor_ok).toBe(true)
      expect(usbOk?.evidence.usb_rtt_ms).toBe(1.25)
      expect(usbOk?.evidence.usb_detach_ok).toBe(true)
      expect(usbOk?.evidence.usb_failure_stage).toBe('ok')

      const okCorr = new DiagnosticCorrelator().correlate(okChecks)
      expect(okCorr.rootCauses.find(r => r.id === 'RC-09')).toBeUndefined()

      // Case 2: Missing sockets + mock diag returning socket_missing -> L4-USB-01 warns and correlates to RC-09
      const emptyDbusDir = path.join(tmpDir, 'dbus-empty')
      fs.mkdirSync(emptyDbusDir, { recursive: true })
      const missDiagScript = path.join(tmpDir, 'mock-diag-miss.sh')
      fs.writeFileSync(
        missDiagScript,
        `#!/bin/sh
echo '{"status":"ok","exit_code":0,"protocol_version_client":1,"protocol_version_server":1,"auth_ok":true,"codec":"H264","width":1280,"height":720,"frames_received":8,"idr_frames":1,"has_sps_pps":true,"ping_rtt_ms":0.5,"avg_encode_us":500,"measured_fps":60,"input_probe_sent":true,"usb_probe_attempted":true,"usb_slot":3,"usb_attach_ok":false,"usb_attach_error":"socket_missing","usb_hello_ok":false,"usb_descriptor_ok":false,"usb_rtt_ms":null,"usb_detach_ok":false,"usb_failure_stage":"socket_missing"}'
`,
        { mode: 0o755 }
      )
      process.env.INFINIGPU_DIAG_BIN = missDiagScript
      process.env.INFINIGPU_DBUS_DIR = emptyDbusDir

      const missChecks = await collectL4InfiniGpu(SAMPLE_VM, {
        includeHeadlessProbe: true,
        includeActiveProbes: false
      })
      const probeOk = missChecks.find(c => c.id === 'L4-PROBE-01')
      expect(probeOk?.status).toBe('pass') // Video probe remains unaffected by USB failure

      const usbMiss = missChecks.find(c => c.id === 'L4-USB-01')
      expect(usbMiss).toBeDefined()
      expect(usbMiss?.status).toBe('warn')
      expect(usbMiss?.evidence.usb_sockets_present).toBe(false)
      expect(usbMiss?.evidence.usb_socket_count).toBe(0)
      expect(usbMiss?.evidence.usb_attach_ok).toBe(false)
      expect(usbMiss?.evidence.usb_attach_error).toBe('socket_missing')
      expect(usbMiss?.evidence.usb_failure_stage).toBe('socket_missing')

      const missCorr = new DiagnosticCorrelator().correlate(missChecks)
      const rc09 = missCorr.rootCauses.find(r => r.id === 'RC-09')
      expect(rc09).toBeDefined()
      expect(rc09?.severity).toBe('warning')
      expect(rc09?.checkIds).toEqual(['L4-USB-01'])
      expect(rc09?.recommendedAction).toContain('xHCI')

      // Case 3: Stopped VM skips L4-USB-01 cleanly
      const stoppedChecks = await collectL4InfiniGpu({ ...SAMPLE_VM, status: 'stopped' }, { includeActiveProbes: false })
      const usbSkip = stoppedChecks.find(c => c.id === 'L4-USB-01')
      expect(usbSkip?.status).toBe('skip')
    } finally {
      global.fetch = origFetch
      if (origDiagBin === undefined) delete process.env.INFINIGPU_DIAG_BIN
      else process.env.INFINIGPU_DIAG_BIN = origDiagBin
      if (origDbusDir === undefined) delete process.env.INFINIGPU_DBUS_DIR
      else process.env.INFINIGPU_DBUS_DIR = origDbusDir
      if (origHostUrl === undefined) delete process.env.INFINIGPU_HOST_HTTP_URL
      else process.env.INFINIGPU_HOST_HTTP_URL = origHostUrl
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  test('L4-AUD-01 verifies --audio-probe --audio-window-ms 800, passes on 440 Hz & idle desktop, fails + correlates RC-10 on SPMC discontinuities, and skips when stopped', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'infinibay-l4-aud-'))
    const origDiagBin = process.env.INFINIGPU_DIAG_BIN
    const origHostUrl = process.env.INFINIGPU_HOST_HTTP_URL
    const origFetch = global.fetch

    try {
      global.fetch = jest.fn().mockResolvedValue({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ status: 'ok', gpus: 1, nvenc_available: true, proto_ver: 1, version: '0.1.0-dm' })
      }) as unknown as typeof fetch
      process.env.INFINIGPU_HOST_HTTP_URL = 'http://127.0.0.1:19444'

      // Case 1: Healthy live 440 Hz audio stream -> L4-AUD-01 PASS & verifies --audio-probe --audio-window-ms 800 args
      const okAudScript = path.join(tmpDir, 'mock-aud-ok.sh')
      fs.writeFileSync(
        okAudScript,
        `#!/bin/sh
if ! echo "$*" | grep -q -- "--audio-probe"; then echo '{"error":"missing_audio_probe_flag"}'; exit 2; fi
if ! echo "$*" | grep -q -- "--audio-window-ms 800"; then echo '{"error":"missing_audio_window_ms_800"}'; exit 2; fi
echo '{"status":"ok","exit_code":0,"protocol_version_client":1,"protocol_version_server":1,"auth_ok":true,"codec":"H264","width":1280,"height":720,"frames_received":8,"idr_frames":1,"has_sps_pps":true,"ping_rtt_ms":0.4,"avg_encode_us":500,"measured_fps":60,"input_probe_sent":true,"audio_probe_enabled":true,"audio_packets":80,"audio_bytes_total":153600,"audio_samples_total":76800,"audio_codec":"pcm_s16le","audio_sample_rate":48000,"audio_channels":2,"audio_decode_errors":0,"audio_alignment_errors":0,"audio_format_changes":0,"audio_ts_regressions":0,"audio_gap_events":0,"audio_max_gap_ms":11,"audio_discontinuity_events":0,"audio_boundary_max_step":921,"audio_intra_max_step":922,"audio_clipped_samples":0,"audio_rms_dbfs":-9.24,"audio_silence_only":false,"audio_est_freq_hz":440.0,"audio_playout_underruns":0,"audio_playout_overruns":0,"audio_health_status":"ok"}'
`,
        { mode: 0o755 }
      )
      process.env.INFINIGPU_DIAG_BIN = okAudScript

      const okChecks = await collectL4InfiniGpu(SAMPLE_VM, {
        includeHeadlessProbe: true,
        includeActiveProbes: false
      })
      const audOk = okChecks.find(c => c.id === 'L4-AUD-01')
      expect(audOk).toBeDefined()
      expect(audOk?.status).toBe('pass')
      expect(audOk?.severity).toBe('info')
      expect(audOk?.evidence.audio_health_status).toBe('ok')
      expect(audOk?.evidence.audio_packets).toBe(80)
      expect(audOk?.evidence.audio_est_freq_hz).toBe(440)
      expect(audOk?.evidence.audio_discontinuity_events).toBe(0)
      expect(audOk?.evidence.audio_playout_underruns).toBe(0)
      const okCorr = new DiagnosticCorrelator().correlate(okChecks)
      expect(okCorr.rootCauses.find(r => r.id === 'RC-10')).toBeUndefined()

      // Case 2: SPMC slice-drop discontinuity ('corrupt', 12 discontinuities) -> L4-AUD-01 FAIL + RC-10 critical (L4-PROBE-01 stays PASS!)
      const corruptAudScript = path.join(tmpDir, 'mock-aud-corrupt.sh')
      fs.writeFileSync(
        corruptAudScript,
        `#!/bin/sh
echo '{"status":"ok","exit_code":0,"protocol_version_client":1,"protocol_version_server":1,"auth_ok":true,"codec":"H264","width":1280,"height":720,"frames_received":8,"idr_frames":1,"has_sps_pps":true,"ping_rtt_ms":0.4,"avg_encode_us":500,"measured_fps":60,"input_probe_sent":true,"audio_probe_enabled":true,"audio_packets":40,"audio_bytes_total":30720,"audio_samples_total":15360,"audio_codec":"pcm_s16le","audio_sample_rate":48000,"audio_channels":2,"audio_decode_errors":0,"audio_alignment_errors":0,"audio_format_changes":0,"audio_ts_regressions":0,"audio_gap_events":0,"audio_max_gap_ms":9,"audio_discontinuity_events":12,"audio_boundary_max_step":21900,"audio_intra_max_step":922,"audio_clipped_samples":0,"audio_rms_dbfs":-9.24,"audio_silence_only":false,"audio_est_freq_hz":440.0,"audio_playout_underruns":0,"audio_playout_overruns":0,"audio_health_status":"corrupt"}'
`,
        { mode: 0o755 }
      )
      process.env.INFINIGPU_DIAG_BIN = corruptAudScript

      const corruptChecks = await collectL4InfiniGpu(SAMPLE_VM, {
        includeHeadlessProbe: true,
        includeActiveProbes: false
      })
      const probePass = corruptChecks.find(c => c.id === 'L4-PROBE-01')
      expect(probePass?.status).toBe('pass')

      const audFail = corruptChecks.find(c => c.id === 'L4-AUD-01')
      expect(audFail).toBeDefined()
      expect(audFail?.status).toBe('fail')
      expect(audFail?.severity).toBe('critical')
      expect(audFail?.evidence.audio_health_status).toBe('corrupt')
      expect(audFail?.evidence.audio_discontinuity_events).toBe(12)

      const corruptCorr = new DiagnosticCorrelator().correlate(corruptChecks)
      const rc10 = corruptCorr.rootCauses.find(r => r.id === 'RC-10')
      expect(rc10).toBeDefined()
      expect(rc10?.severity).toBe('critical')
      expect(rc10?.checkIds).toEqual(['L4-AUD-01'])
      expect(rc10?.recommendedAction).toContain('HAU0')
      expect(rc10?.recommendedAction).toContain('AudioPlayoutController')

      // Case 3: Idle desktop (0 audio packets, 'idle_silence') -> L4-AUD-01 PASS & no RC-10
      const idleAudScript = path.join(tmpDir, 'mock-aud-idle.sh')
      fs.writeFileSync(
        idleAudScript,
        `#!/bin/sh
echo '{"status":"ok","exit_code":0,"protocol_version_client":1,"protocol_version_server":1,"auth_ok":true,"codec":"H264","width":1280,"height":720,"frames_received":8,"idr_frames":1,"has_sps_pps":true,"ping_rtt_ms":0.4,"avg_encode_us":500,"measured_fps":60,"input_probe_sent":true,"audio_probe_enabled":true,"audio_packets":0,"audio_bytes_total":0,"audio_samples_total":0,"audio_codec":"none","audio_sample_rate":0,"audio_channels":0,"audio_decode_errors":0,"audio_alignment_errors":0,"audio_format_changes":0,"audio_ts_regressions":0,"audio_gap_events":0,"audio_max_gap_ms":0,"audio_discontinuity_events":0,"audio_boundary_max_step":0,"audio_intra_max_step":0,"audio_clipped_samples":0,"audio_rms_dbfs":-120.0,"audio_silence_only":true,"audio_est_freq_hz":0.0,"audio_playout_underruns":0,"audio_playout_overruns":0,"audio_health_status":"idle_silence"}'
`,
        { mode: 0o755 }
      )
      process.env.INFINIGPU_DIAG_BIN = idleAudScript

      const idleChecks = await collectL4InfiniGpu(SAMPLE_VM, {
        includeHeadlessProbe: true,
        includeActiveProbes: false
      })
      const audIdle = idleChecks.find(c => c.id === 'L4-AUD-01')
      expect(audIdle).toBeDefined()
      expect(audIdle?.status).toBe('pass')
      expect(audIdle?.evidence.audio_health_status).toBe('idle_silence')
      expect(audIdle?.evidence.audio_packets).toBe(0)
      expect(new DiagnosticCorrelator().correlate(idleChecks).rootCauses.find(r => r.id === 'RC-10')).toBeUndefined()

      // Case 4: Stopped VM -> L4-AUD-01 SKIP
      const stoppedChecks = await collectL4InfiniGpu({ ...SAMPLE_VM, status: 'stopped' }, { includeActiveProbes: false })
      const audSkip = stoppedChecks.find(c => c.id === 'L4-AUD-01')
      expect(audSkip).toBeDefined()
      expect(audSkip?.status).toBe('skip')
    } finally {
      global.fetch = origFetch
      if (origDiagBin === undefined) delete process.env.INFINIGPU_DIAG_BIN
      else process.env.INFINIGPU_DIAG_BIN = origDiagBin
      if (origHostUrl === undefined) delete process.env.INFINIGPU_HOST_HTTP_URL
      else process.env.INFINIGPU_HOST_HTTP_URL = origHostUrl
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })
})

describe('GpuBottleneckProfiler (6-stage pipeline analysis, RC-11 & POST /gpu-benchmark)', () => {
  test('(a) all-healthy 60 FPS NVENC/Helios pipeline returns optimal and primaryBottleneck: null', () => {
    const report = analyzeGpuBottlenecks({
      vmRunning: true,
      gpuMode: 'shared',
      os: 'Windows 11',
      graphicProtocol: 'infinigpu',
      heliosHostHealthy: true,
      heliosShmPresent: true,
      heliosHostState: 2,
      heliosGuestState: 2,
      heliosShmHandshakeOk: true,
      heliosActiveClients: 1,
      heliosAgentState: 'running',
      heliosShmDriver: 'helios_shm.sys',
      heliosShmLoaded: true,
      khronosRegOk: true,
      dxvkPresent: true,
      heliosActiveProbeMs: 3.2,
      heliosActiveProbeOk: true,
      stickyDeviceLost: false,
      asyncErrorCount: 0,
      pendingSyncSlots: 0,
      hostGpuUtilizationPct: 42,
      hostGpuTemperatureC: 61,
      hostGpuVramUsedMb: 2048,
      hostGpuVramUsableMb: 12288,
      hostGpuVramBurstFreeMb: 8192,
      hostGpuActiveVms: 1,
      guestCaptureFps: 60,
      hprsSocketExists: true,
      hprsActiveSurfaces: 1,
      hprsZeroCopySurfaces: 1,
      hprsFramesPresented: 600,
      hprsFramesZeroCopy: 600,
      hprsFramesFallbackStaging: 0,
      hprsInFlightPresents: 0,
      hprsDemoteDesktopEvents: 0,
      avgEncodeUs: 2400,
      minEncodeUs: 1800,
      maxEncodeUs: 3600,
      nvencAvailable: true,
      vaapiAvailable: false,
      softwareFallback: false,
      encoderBackend: 'nvenc',
      framesEncoded: 1200,
      streamBitrateMbps: 18.5,
      pingRttMs: 1.8,
      measuredStreamFps: 60,
      clientDecoderBackend: 'cuvid',
      clientHwdecActive: true,
      clientDecodeP95Ms: 2.1,
      clientRttP95Ms: 3.4,
      clientJitterMs: 0.7,
      clientTrappedFrames: 0,
      clientPFrameDrops: 0,
      clientAudioUnderruns: 0,
      clientFps: 60
    })

    expect(report.budgetMs).toBe(GPU_FRAME_BUDGET_MS)
    expect(report.overallRating).toBe('optimal')
    expect(report.primaryBottleneck).toBeNull()
    expect(report.stages).toHaveLength(6)
    expect(report.stages.every(s => s.status === 'healthy')).toBe(true)
    expect(report.measuredCaptureFps).toBe(60)
    expect(report.measuredStreamFps).toBe(60)
    expect(report.measuredEncodeMs).toBe(2.4)
    expect(report.measuredBitrateMbps).toBe(18.5)
    expect(report.measuredRttMs).toBe(3.4)

    const bnkCheck = buildGpuBottleneckCheck(report)
    expect(bnkCheck.id).toBe('L4-BNK-01')
    expect(bnkCheck.status).toBe('pass')
    expect(bnkCheck.evidence.bottleneck_detected).toBe(false)
    expect(new DiagnosticCorrelator().correlate([bnkCheck]).rootCauses.find(r => r.id === 'RC-11')).toBeUndefined()
  })

  test('(b) Guest CPU software fallback (Windows WARP / Brave SwiftShader) flags guest_api_routing bottleneck + RC-11', () => {
    const report = analyzeGpuBottlenecks({
      vmRunning: true,
      gpuMode: 'shared',
      os: 'Windows 11',
      graphicProtocol: 'infinigpu',
      heliosHostHealthy: true,
      heliosShmPresent: true,
      heliosHostState: 2,
      heliosGuestState: 0,
      heliosShmHandshakeOk: false,
      heliosActiveClients: 0,
      khronosRegOk: false,
      dxvkPresent: false,
      hprsFramesPresented: 0,
      guestCaptureFps: 24,
      hostGpuUtilizationPct: 4,
      hostGpuTemperatureC: 44,
      hostGpuVramBurstFreeMb: 10240,
      avgEncodeUs: 2100,
      nvencAvailable: true,
      softwareFallback: false,
      pingRttMs: 2.0,
      measuredStreamFps: 24
    })

    expect(report.overallRating).toBe('critical')
    expect(report.primaryBottleneck).not.toBeNull()
    expect(report.primaryBottleneck?.stageId).toBe('guest_api_routing')
    expect(report.primaryBottleneck?.component).toBe('guest_driver')
    expect(report.primaryBottleneck?.summary).toContain('Software Rasterizer Fallback')

    const stage1 = report.stages.find(s => s.id === 'guest_api_routing')
    expect(stage1?.status).toBe('critical_bottleneck')
    expect(stage1?.metrics.software_rasterizer_fallback).toBe(true)

    const bnkCheck = buildGpuBottleneckCheck(report)
    expect(bnkCheck.status).toBe('fail')
    const corr = new DiagnosticCorrelator().correlate([bnkCheck])
    const rc11 = corr.rootCauses.find(r => r.id === 'RC-11')
    expect(rc11).toBeDefined()
    expect(rc11?.severity).toBe('critical')
    expect(rc11?.checkIds).toEqual(['L4-BNK-01'])
  })

  test('(c) NVENC software fallback / slow 18 ms encode flags video_encode critical bottleneck + RC-11', () => {
    const report = analyzeGpuBottlenecks({
      vmRunning: true,
      gpuMode: 'shared',
      os: 'Ubuntu 24.04',
      graphicProtocol: 'infinigpu',
      heliosHostHealthy: true,
      heliosShmPresent: true,
      heliosHostState: 2,
      heliosGuestState: 2,
      heliosShmHandshakeOk: true,
      heliosActiveProbeMs: 4.5,
      hostGpuUtilizationPct: 35,
      hostGpuTemperatureC: 58,
      hostGpuVramBurstFreeMb: 8000,
      guestCaptureFps: 60,
      hprsSocketExists: true,
      hprsFramesPresented: 400,
      hprsFramesZeroCopy: 400,
      hprsFramesFallbackStaging: 0,
      avgEncodeUs: 18_200,
      nvencAvailable: false,
      vaapiAvailable: false,
      softwareFallback: true,
      encoderBackend: 'libx264',
      streamBitrateMbps: 12.0,
      pingRttMs: 2.5,
      measuredStreamFps: 38
    })

    expect(report.overallRating).toBe('critical')
    expect(report.primaryBottleneck?.stageId).toBe('video_encode')
    expect(report.primaryBottleneck?.component).toBe('infinigpu_encoder')
    expect(report.measuredEncodeMs).toBe(18.2)

    const encStage = report.stages.find(s => s.id === 'video_encode')
    expect(encStage?.status).toBe('critical_bottleneck')
    expect(encStage?.latencyMs).toBe(18.2)
    expect(encStage?.budgetPct).toBeGreaterThan(100)

    const bnkCheck = buildGpuBottleneckCheck(report)
    expect(bnkCheck.status).toBe('fail')
    const corr = new DiagnosticCorrelator().correlate([bnkCheck])
    const rc11 = corr.rootCauses.find(r => r.id === 'RC-11')
    expect(rc11).toBeDefined()
    expect(rc11?.title).toContain('infinigpu_encoder')
  })

  test('(d) Host GPU 98% saturation flags host_gpu_exec critical bottleneck', () => {
    const report = analyzeGpuBottlenecks({
      vmRunning: true,
      gpuMode: 'shared',
      os: 'Windows 11',
      heliosHostHealthy: true,
      heliosShmPresent: true,
      heliosHostState: 2,
      heliosGuestState: 2,
      heliosShmHandshakeOk: true,
      heliosActiveProbeMs: 6.0,
      hostGpuUtilizationPct: 98,
      hostGpuTemperatureC: 79,
      hostGpuVramUsedMb: 11200,
      hostGpuVramUsableMb: 12288,
      hostGpuVramBurstFreeMb: 180,
      hostGpuActiveVms: 4,
      guestCaptureFps: 42,
      hprsSocketExists: true,
      hprsFramesPresented: 200,
      hprsFramesZeroCopy: 200,
      hprsFramesFallbackStaging: 0,
      avgEncodeUs: 3100,
      nvencAvailable: true,
      softwareFallback: false,
      pingRttMs: 2.0,
      measuredStreamFps: 42
    })

    expect(report.overallRating).toBe('critical')
    expect(report.primaryBottleneck?.stageId).toBe('host_gpu_exec')
    expect(report.primaryBottleneck?.component).toBe('host_gpu')
    const gpuStage = report.stages.find(s => s.id === 'host_gpu_exec')
    expect(gpuStage?.status).toBe('critical_bottleneck')
    expect(gpuStage?.metrics.utilization_pct).toBe(98)
    expect(gpuStage?.metrics.vram_burst_free_mb).toBe(180)
  })

  test('(e) Client decoder lag 22 ms + frame drops flags transport_client (client_decoder) critical bottleneck', () => {
    const report = analyzeGpuBottlenecks({
      vmRunning: true,
      gpuMode: 'shared',
      os: 'Windows 11',
      heliosHostHealthy: true,
      heliosShmPresent: true,
      heliosHostState: 2,
      heliosGuestState: 2,
      heliosShmHandshakeOk: true,
      heliosActiveProbeMs: 3.0,
      hostGpuUtilizationPct: 45,
      hostGpuTemperatureC: 62,
      hostGpuVramBurstFreeMb: 7000,
      guestCaptureFps: 60,
      hprsSocketExists: true,
      hprsFramesPresented: 300,
      hprsFramesZeroCopy: 300,
      hprsFramesFallbackStaging: 0,
      avgEncodeUs: 2200,
      nvencAvailable: true,
      softwareFallback: false,
      pingRttMs: 3.0,
      measuredStreamFps: 60,
      clientDecoderBackend: 'sw-fallback',
      clientHwdecActive: false,
      clientDecodeP95Ms: 22.4,
      clientRttP95Ms: 8.5,
      clientJitterMs: 2.1,
      clientTrappedFrames: 9,
      clientPFrameDrops: 14,
      clientAudioUnderruns: 2,
      clientFps: 31
    })

    expect(report.overallRating).toBe('critical')
    expect(report.primaryBottleneck?.stageId).toBe('transport_client')
    expect(report.primaryBottleneck?.component).toBe('client_decoder')
    const txStage = report.stages.find(s => s.id === 'transport_client')
    expect(txStage?.status).toBe('critical_bottleneck')
    expect(txStage?.latencyMs).toBe(22.4)
    expect(txStage?.metrics.trapped_frames).toBe(9)
    expect(txStage?.metrics.p_frame_drops).toBe(14)
  })

  test('(f) POST /api/diagnostics/vms/:id/gpu-benchmark scrubs PII, enforces fail-closed 422 Canary Gate, and bundles bottleneck.json', async () => {
    ;(verifyRequestAuth as jest.Mock).mockResolvedValue({
      user: { id: 'user-uuid-111122223333', email: SAMPLE_VM.ownerEmail }
    })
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
      user: { email: SAMPLE_VM.ownerEmail, firstName: 'Alice', lastName: 'Smith' },
      node: { name: SAMPLE_VM.nodeName },
      department: { name: SAMPLE_VM.departmentName, gatewayIP: '10.99.0.1' },
      configuration: SAMPLE_VM.configuration
    })

    // 1. Clean GPU benchmark endpoint returns 200 with Zero-PII scrubbed output & canaryGate passed
    const cleanSvc = new DiagnosticBundleService({
      disableDebugStatePersistence: true,
      minRunIntervalMs: 0,
      collectors: {
        L1: makePassCollector('L1', 'L1-OS-01'),
        L2: makePassCollector('L2', 'L2-VMM-01'),
        L3: makePassCollector('L3', 'L3-HOST-01'),
        L4: makePassCollector('L4', 'L4-HOST-01'),
        L5: makePassCollector('L5', 'L5-HB-01'),
        L6: makePassCollector('L6', 'L6-DB-01')
      },
      gpuBenchmarkRunner: async () => {
        const rep = analyzeGpuBottlenecks({
          vmRunning: true,
          gpuMode: 'shared',
          os: 'Windows 11',
          heliosHostHealthy: true,
          heliosShmPresent: true,
          heliosHostState: 2,
          heliosGuestState: 2,
          heliosShmHandshakeOk: true,
          heliosActiveProbeMs: 2.5,
          hostGpuUtilizationPct: 30,
          hostGpuTemperatureC: 55,
          hostGpuVramBurstFreeMb: 9000,
          guestCaptureFps: 60,
          hprsSocketExists: true,
          hprsFramesPresented: 100,
          hprsFramesZeroCopy: 100,
          hprsFramesFallbackStaging: 0,
          avgEncodeUs: 2000,
          nvencAvailable: true,
          softwareFallback: false,
          pingRttMs: 1.5,
          measuredStreamFps: 60
        })
        // Plant VM name & email inside finding to verify DiagnosticSanitizer scrubs it cleanly!
        rep.stages[0].finding += ` on ${SAMPLE_VM.vmName} (${SAMPLE_VM.ownerEmail})`
        return rep
      }
    })

    const app = express()
    app.use(express.json())
    app.use('/api/diagnostics', createDiagnosticsRouter(() => cleanSvc))

    const res = await request(app).post(`/api/diagnostics/vms/${SAMPLE_VM.vmId}/gpu-benchmark`).send({})
    expect(res.status).toBe(200)
    expect(res.body.ok).toBe(true)
    expect(res.body.canaryGate.passed).toBe(true)
    expect(res.body.canaryGate.hitsCount).toBe(0)
    expect(res.body.report.overallRating).toBe('optimal')
    expect(JSON.stringify(res.body)).not.toContain(SAMPLE_VM.vmName)
    expect(JSON.stringify(res.body)).not.toContain(SAMPLE_VM.ownerEmail)

    // Verify full diagnostic run bundles bottleneck.json and renders GPU Bottleneck Profile in summary.md
    const bundle = await cleanSvc.runDiagnostics(SAMPLE_VM, 'user-uuid-111122223333', { bypassRateLimit: true })
    expect(bundle.gpuBottleneck).toBeDefined()
    expect(bundle.files.some(f => f.path === 'bottleneck.json')).toBe(true)
    expect(bundle.summaryMarkdown).toContain('## GPU Bottleneck Profile')
    const l4 = bundle.layers.find(l => l.layer === 'L4')
    expect(l4?.checks.some(c => c.id === 'L4-BNK-01')).toBe(true)
    cleanSvc.dispose()

    // 2. Fail-closed Canary Gate returns 422 if unscrubbed secret slips past sanitization
    const leakySvc = new DiagnosticBundleService({
      disableDebugStatePersistence: true,
      minRunIntervalMs: 0,
      gpuBenchmarkRunner: async (_vm, opts) => {
        opts.registerDynamicCanary?.('MintedBenchmarkSecretTicketXYZ987654321')
        return analyzeGpuBottlenecks({ vmRunning: true, gpuMode: 'shared' })
      },
      beforeCanaryScanHook: (files) =>
        files.map(f => ({
          ...f,
          content: `${f.content}\n// leaked ticket=MintedBenchmarkSecretTicketXYZ987654321`
        }))
    })

    const leakyApp = express()
    leakyApp.use(express.json())
    leakyApp.use('/api/diagnostics', createDiagnosticsRouter(() => leakySvc))

    const blockedRes = await request(leakyApp).post(`/api/diagnostics/vms/${SAMPLE_VM.vmId}/gpu-benchmark`).send({})
    expect(blockedRes.status).toBe(422)
    expect(blockedRes.body.code).toBe('DIAGNOSTIC_SANITIZATION_GATE_BLOCKED')
    expect(blockedRes.body.canaryGate.passed).toBe(false)
    expect(blockedRes.body.canaryGate.hitsCount).toBeGreaterThan(0)
    expect(JSON.stringify(blockedRes.body)).not.toContain('MintedBenchmarkSecretTicketXYZ987654321')
    leakySvc.dispose()
  })
})

describe('RFC-0003 INT-04: WDDM 2.x Diagnostics (L3-WDDM-01, L5 unified KMD, RC-12, Bottleneck Profiler & PS1 lockstep)', () => {
  function buildTestShmBuf (opts: {
    wddmActive?: boolean
    primarySurfaceId?: number
    activePresentId?: number
    vsyncSeq?: number
    fenceCompleted?: number
    fenceNode1?: number
    irqArmed?: number
    stickyLost?: boolean
  } = {}): Buffer {
    const buf = Buffer.alloc(16384)
    buf.writeUInt32LE(HELIOS_SHM_MAGIC_U32, SB_OFF_MAGIC)
    buf.writeUInt32LE(4, SB_OFF_QUEUE_COUNT)
    buf.writeUInt32LE(QPC_DEFAULT_STRIDE, SB_OFF_QUEUE_CTRL_STRIDE)
    buf.writeBigUInt64LE(BigInt(HSB_DEFAULT_BASE), SB_OFF_STATUS_BLOCK_OFFSET)
    buf.writeBigUInt64LE(BigInt(QPC_DEFAULT_BASE), SB_OFF_QUEUE_TABLE_OFFSET)
    buf.writeBigUInt64LE(BigInt(7), SB_OFF_SESSION_EPOCH)
    buf.writeUInt32LE(2, SB_OFF_HOST_STATE)
    buf.writeUInt32LE(2, SB_OFF_GUEST_STATE)
    buf.writeBigUInt64LE(BigInt(256 * 1024 * 1024), HSB_DEFAULT_BASE + HSB_OFF_VRAM_USED_BYTES)
    buf.writeBigUInt64LE(BigInt(4096 * 1024 * 1024), HSB_DEFAULT_BASE + HSB_OFF_VRAM_HARD_LIMIT_BYTES)
    buf.writeUInt32LE(0, HSB_DEFAULT_BASE + HSB_OFF_VRAM_PRESSURE_LEVEL)
    buf.writeUInt32LE(opts.stickyLost ? 1 : 0, HSB_DEFAULT_BASE + HSB_OFF_STICKY_DEVICE_LOST)

    if (opts.wddmActive) {
      buf.writeBigUInt64LE(BigInt(opts.fenceCompleted ?? 420), HSB_DEFAULT_BASE + HSB_OFF_KMD_FENCE_COMPLETED)
      buf.writeBigUInt64LE(BigInt(opts.fenceNode1 ?? 120), HSB_DEFAULT_BASE + HSB_OFF_KMD_FENCE_NODE1_COMPLETED)
      buf.writeBigUInt64LE(BigInt(opts.vsyncSeq ?? 3600), HSB_DEFAULT_BASE + HSB_OFF_KMD_VSYNC_SEQ)
      buf.writeUInt32LE(opts.irqArmed ?? 0, HSB_DEFAULT_BASE + HSB_OFF_KMD_IRQ_ARMED)
      buf.writeUInt32LE(opts.primarySurfaceId ?? HPRS_PERSISTENT_DESKTOP_SURFACE_ID, HSB_DEFAULT_BASE + HSB_OFF_KMD_ACTIVE_PRIMARY_SURFACE_ID)
      buf.writeBigUInt64LE(BigInt(opts.activePresentId ?? 900), HSB_DEFAULT_BASE + HSB_OFF_KMD_ACTIVE_PRESENT_ID)
      // Populate two KMD monitored fence sync slots in [320..383]
      buf.writeBigUInt64LE(BigInt(12), HSB_DEFAULT_BASE + HSB_OFF_SYNC_SLOTS + SYNC_SLOT_KMD_START * 8)
      buf.writeBigUInt64LE(BigInt(34), HSB_DEFAULT_BASE + HSB_OFF_SYNC_SLOTS + (SYNC_SLOT_KMD_START + 1) * 8)
    }
    return buf
  }

  test('parseHeliosShmHeader parses CL3 (0x10C0..0x1100) + KMD sync_slots[320..383] and collectL3Helios emits L3-WDDM-01', async () => {
    const buf = buildTestShmBuf({ wddmActive: true })
    const snap = parseHeliosShmHeader(buf)
    expect(snap.magicOk).toBe(true)
    expect(snap.kmdFenceCompleted).toBe(420)
    expect(snap.kmdFenceNode1Completed).toBe(120)
    expect(snap.kmdVsyncSeq).toBe(3600)
    expect(snap.kmdIrqArmed).toBe(0)
    expect(snap.kmdActivePrimarySurfaceId).toBe(HPRS_PERSISTENT_DESKTOP_SURFACE_ID)
    expect(snap.kmdActivePresentId).toBe(900)
    expect(snap.kmdMonitoredSyncSlotsCount).toBe(2)

    // Test live collector emitting L3-WDDM-01 pass on healthy CL3, fail on lost primary, skip on legacy SHM
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'infinibay-wddm-shm-'))
    const origUrl = process.env.HELIOS_HOST_HTTP_URL
    process.env.HELIOS_HOST_HTTP_URL = 'http://127.0.0.1:1' // fast fail HTTP, isolate SHM binary collector
    try {
      const healthyPath = path.join(tmpDir, 'healthy.shm')
      fs.writeFileSync(healthyPath, buf)
      const passChecks = await collectL3Helios(SAMPLE_VM, {
        includeActiveProbes: false,
        sharedState: { heliosShmPath: healthyPath }
      })
      const wddmPass = passChecks.find(c => c.id === 'L3-WDDM-01')
      expect(wddmPass).toBeDefined()
      expect(wddmPass?.status).toBe('pass')
      expect(wddmPass?.evidence.wddm_active).toBe(true)
      expect(wddmPass?.evidence.kmd_persistent_desktop_pinned).toBe(true)
      expect(wddmPass?.evidence.kmd_active_primary_surface_hex).toBe('0xffff0001')
      expect(wddmPass?.evidence.kmd_monitored_sync_slots).toBe(2)

      const lostPrimaryPath = path.join(tmpDir, 'lost-primary.shm')
      fs.writeFileSync(lostPrimaryPath, buildTestShmBuf({ wddmActive: true, primarySurfaceId: 0, activePresentId: 50 }))
      const failChecks = await collectL3Helios(SAMPLE_VM, {
        includeActiveProbes: false,
        sharedState: { heliosShmPath: lostPrimaryPath }
      })
      const wddmFail = failChecks.find(c => c.id === 'L3-WDDM-01')
      expect(wddmFail?.status).toBe('fail')

      const legacyPath = path.join(tmpDir, 'legacy.shm')
      fs.writeFileSync(legacyPath, buildTestShmBuf({ wddmActive: false }))
      const skipChecks = await collectL3Helios(SAMPLE_VM, {
        includeActiveProbes: false,
        sharedState: { heliosShmPath: legacyPath }
      })
      const wddmSkip = skipChecks.find(c => c.id === 'L3-WDDM-01')
      expect(wddmSkip?.status).toBe('skip')
      expect(wddmSkip?.evidence.wddm_active).toBe(false)
    } finally {
      if (origUrl === undefined) delete process.env.HELIOS_HOST_HTTP_URL
      else process.env.HELIOS_HOST_HTTP_URL = origUrl
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  test('L5GuestCollector accepts unified helios_kmd.sys without false-fail when legacy helios_shm.sys is absent', async () => {
    const checksPass = await collectL5Guest(
      SAMPLE_VM,
      {
        offlineGuestDiag: {
          vmId: SAMPLE_VM.vmId,
          os: 'windows',
          osVersion: '10.0.22631',
          uploadedAtIso: new Date().toISOString(),
          expiresAtMs: Date.now() + 60_000,
          expiresAtIso: new Date(Date.now() + 60_000).toISOString(),
          checksCount: 17,
          checks: {
            viosock_pnp_err: 0,
            wsp_service_state: 'running',
            infiniservice_state: 'running',
            infiniservice_depends_on_wsp: true,
            helios_shm_driver: 'missing',
            helios_shm_loaded: false,
            helios_kmd_driver: 'helios_kmd.sys',
            wddm_version: '2.7',
            umd11_loaded: true,
            umd12_loaded: true,
            ogl_loaded: true,
            tdr_4101_count: 0,
            minidump_count: 0,
            dxdiag_d3d_accel: 'enabled',
            khronos_reg_ok: true,
            dxvk_present: false,
            hvci_enabled: false
          }
        }
      },
      null
    )
    const offPass = checksPass.find(c => c.id === 'L5-OFFLINE-01')
    expect(offPass?.status).toBe('pass')
    expect(offPass?.evidence.unified_wddm_active).toBe(true)

    // BasicDisplay fallback + Event 4101 TDR MUST fail cleanly
    const checksFail = await collectL5Guest(
      SAMPLE_VM,
      {
        offlineGuestDiag: {
          vmId: SAMPLE_VM.vmId,
          os: 'windows',
          osVersion: '10.0.22631',
          uploadedAtIso: new Date().toISOString(),
          expiresAtMs: Date.now() + 60_000,
          expiresAtIso: new Date(Date.now() + 60_000).toISOString(),
          checksCount: 5,
          checks: {
            helios_kmd_driver: 'basicdisplay.sys',
            wddm_version: '2.0',
            dxdiag_d3d_accel: 'disabled',
            tdr_4101_count: 2,
            minidump_count: 1
          }
        }
      },
      null
    )
    const offFail = checksFail.find(c => c.id === 'L5-OFFLINE-01')
    expect(offFail?.status).toBe('fail')
    expect(offFail?.summary).toContain('tdr_4101_count=2')
    expect(offFail?.summary).toContain('minidump_count=1')
  })

  test('DiagnosticCorrelator emits RC-12 for BasicDisplay/WARP fallback, Event 4101 TDR, and HPRS persistent desktop demotion', () => {
    const correlator = new DiagnosticCorrelator()

    // Case A: BasicDisplay fallback + Event 4101 TDR
    const outTdr = correlator.correlate([
      {
        id: 'L5-OFFLINE-01',
        layer: 'L5',
        title: 'Offline Guest Diag',
        status: 'fail',
        severity: 'critical',
        summary: 'WDDM fallback + TDR',
        evidence: {
          helios_kmd_driver: 'basicdisplay.sys',
          dxdiag_d3d_accel: 'warp',
          tdr_4101_count: 3,
          minidump_count: 1
        },
        durationMs: 2
      }
    ])
    const rc12Tdr = outTdr.rootCauses.find(r => r.id === 'RC-12')
    expect(rc12Tdr).toBeDefined()
    expect(rc12Tdr?.severity).toBe('critical')
    expect(rc12Tdr?.title).toContain('BasicDisplay/WARP')
    expect(rc12Tdr?.title).toContain('Event 4101 TDR')

    // Case B: HPRS persistent desktop demoted to HFB0
    const outDemote = correlator.correlate([
      {
        id: 'L3-WDDM-01',
        layer: 'L3',
        title: 'WDDM CL3',
        status: 'pass',
        severity: 'info',
        summary: 'WDDM active',
        evidence: {
          wddm_active: true,
          kmd_active_primary_surface_id: HPRS_PERSISTENT_DESKTOP_SURFACE_ID,
          kmd_active_present_id: 200
        },
        durationMs: 2
      },
      {
        id: 'L4-HPRS-01',
        layer: 'L4',
        title: 'HPRS Present',
        status: 'warn',
        severity: 'warning',
        summary: 'Demoted',
        evidence: {
          hprs_socket_exists: true,
          demote_desktop_events: 2
        },
        durationMs: 2
      }
    ])
    const rc12Demote = outDemote.rootCauses.find(r => r.id === 'RC-12')
    expect(rc12Demote).toBeDefined()
    expect(rc12Demote?.severity).toBe('critical')
    expect(rc12Demote?.title).toContain('HPRS persistent desktop')
  })

  test('GpuBottleneckProfiler scores unified WDDM UMD + persistent HPRS desktop cleanly and flags WDDM regressions', () => {
    // 1. Healthy unified WDDM 2.x + persistent HPRS desktop (0xFFFF_0001) even with 0 HFB0 FPS & legacy helios_shm missing
    const healthyReport = analyzeGpuBottlenecks({
      vmRunning: true,
      gpuMode: 'shared',
      os: 'Windows 11',
      heliosHostHealthy: true,
      heliosShmPresent: true,
      heliosHostState: 2,
      heliosGuestState: 2,
      heliosShmDriver: 'missing',
      heliosShmLoaded: false,
      dxvkPresent: false,
      heliosKmdDriver: 'helios_kmd.sys',
      wddmVersion: '2.7',
      umd11Loaded: true,
      umd12Loaded: true,
      oglLoaded: true,
      tdr4101Count: 0,
      minidumpCount: 0,
      dxdiagD3dAccel: 'enabled',
      heliosActiveProbeMs: 2.5,
      heliosActiveProbeOk: true,
      hostGpuUtilizationPct: 22,
      hostGpuTemperatureC: 52,
      hostGpuVramBurstFreeMb: 8000,
      guestCaptureFps: 0,
      hprsSocketExists: true,
      hprsFramesPresented: 120,
      hprsFramesZeroCopy: 120,
      hprsFramesFallbackStaging: 0,
      hprsDemoteDesktopEvents: 0,
      wddmActive: true,
      kmdActivePrimarySurfaceId: HPRS_PERSISTENT_DESKTOP_SURFACE_ID,
      kmdVsyncSeq: 2400,
      kmdFenceCompleted: 300,
      avgEncodeUs: 1800,
      nvencAvailable: true,
      softwareFallback: false,
      pingRttMs: 1.5,
      measuredStreamFps: 60
    })
    expect(healthyReport.overallRating).toBe('optimal')
    expect(healthyReport.stages.find(s => s.id === 'guest_api_routing')?.status).toBe('healthy')
    expect(healthyReport.stages.find(s => s.id === 'present_capture')?.status).toBe('healthy')
    expect(healthyReport.stages.find(s => s.id === 'present_capture')?.metrics.hprs_persistent_desktop_active).toBe(true)

    // 2. Synthesizing from L3-WDDM-01 + L4-HPRS-01 with demote_desktop_events flags present_capture bottleneck
    const demotedReport = synthesizeGpuBottleneckFromChecks(SAMPLE_VM, [
      {
        id: 'L3-HOST-01',
        layer: 'L3',
        title: 'Helios Host',
        status: 'pass',
        severity: 'info',
        summary: 'ok',
        evidence: { helios_reachable: true },
        durationMs: 1
      },
      {
        id: 'L3-SHM-01',
        layer: 'L3',
        title: 'Helios SHM',
        status: 'pass',
        severity: 'info',
        summary: 'ok',
        evidence: { magic_ok: true, host_state: 2, guest_state: 2, handshake_ok: true },
        durationMs: 1
      },
      {
        id: 'L3-WDDM-01',
        layer: 'L3',
        title: 'WDDM CL3',
        status: 'pass',
        severity: 'info',
        summary: 'ok',
        evidence: {
          wddm_active: true,
          kmd_active_primary_surface_id: HPRS_PERSISTENT_DESKTOP_SURFACE_ID,
          kmd_vsync_seq: 1800,
          kmd_fence_completed: 500
        },
        durationMs: 1
      },
      {
        id: 'L4-HPRS-01',
        layer: 'L4',
        title: 'HPRS',
        status: 'warn',
        severity: 'warning',
        summary: 'demoted',
        evidence: { hprs_socket_exists: true, demote_desktop_events: 1 },
        durationMs: 1
      }
    ])
    expect(demotedReport.stages.find(s => s.id === 'present_capture')?.status).toBe('bottleneck')
  })

  test('DiagnosticBundleService allowlists new Zero-PII WDDM fields and keeps PS1 script in exact lockstep', async () => {
    const repoPs1Path = path.resolve(__dirname, '../../../scripts/infinibay-guest-diag.ps1')
    const diskPs1 = fs.readFileSync(repoPs1Path, 'utf8')
    expect(EMBEDDED_WINDOWS_GUEST_DIAG_PS1).toBe(diskPs1)
    for (const key of [
      'helios_kmd_driver',
      'wddm_version',
      'umd11_loaded',
      'umd12_loaded',
      'ogl_loaded',
      'tdr_4101_count',
      'minidump_count',
      'dxdiag_d3d_accel'
    ]) {
      expect(diskPs1).toContain(key)
    }

    const svc = new DiagnosticBundleService({
      minRunIntervalMs: 0,
      disableDebugStatePersistence: true,
      collectors: {
        L1: makePassCollector('L1', 'L1-OS-01'),
        L2: makePassCollector('L2', 'L2-VMM-01'),
        L3: makePassCollector('L3', 'L3-HOST-01'),
        L4: makePassCollector('L4', 'L4-HOST-01'),
        L5: (vm, opts) => collectL5Guest(vm, opts, null),
        L6: makePassCollector('L6', 'L6-DB-01')
      }
    })
    try {
      const stored = svc.storeOfflineGuestDiag(SAMPLE_VM, {
        schema_version: 'infinibay.guest-diag.v1',
        os: 'windows',
        os_version: '10.0.22631',
        generated_utc: '2026-12-30',
        checks: {
          helios_kmd_driver: 'helios_kmd.sys',
          wddm_version: '2.7',
          umd11_loaded: true,
          umd12_loaded: true,
          ogl_loaded: true,
          tdr_4101_count: 0,
          minidump_count: 0,
          dxdiag_d3d_accel: 'enabled',
          helios_shm_driver: 'helios_kmd.sys',
          khronos_reg_ok: true
        }
      })
      expect(stored.accepted).toBe(true)
      expect(stored.canaryGate.passed).toBe(true)
      expect(stored.canaryGate.hitsCount).toBe(0)
      expect(stored.checksMergedCount).toBe(10)

      const run = await svc.runDiagnostics(SAMPLE_VM, 'admin-1', { bypassRateLimit: true })
      expect(run.canaryGate.passed).toBe(true)
      expect(run.canaryGate.hitsCount).toBe(0)
      const l5 = run.layers.find(l => l.layer === 'L5')
      const offCheck = l5?.checks.find(c => c.id === 'L5-OFFLINE-01')
      expect(offCheck?.status).toBe('pass')
      expect(offCheck?.evidence.unified_wddm_active).toBe(true)
      expect(offCheck?.evidence.helios_kmd_driver).toBe('helios_kmd.sys')
      expect(offCheck?.evidence.wddm_version).toBe('2.7')
      expect(offCheck?.evidence.umd11_loaded).toBe(true)
      expect(offCheck?.evidence.tdr_4101_count).toBe(0)
    } finally {
      svc.dispose()
    }
  })

  // ==========================================================================
  // 14. L5-GPU-01 & RC-13: Default Guest GPU Acceleration (Zero-Override)
  // ==========================================================================
  describe('L5-GPU-01 & RC-13 — Default Guest GPU Acceleration (Linux & Windows)', () => {
    const linuxVm = { ...SAMPLE_VM, os: 'ubuntu' }
    const winVm = { ...SAMPLE_VM, os: 'Windows 11' }

    test('byte-exact lockstep for BOTH Linux .sh and Windows .ps1 scripts with all required Zero-PII keys', () => {
      const repoShPath = path.resolve(__dirname, '../../../scripts/infinibay-guest-diag.sh')
      const repoPs1Path = path.resolve(__dirname, '../../../scripts/infinibay-guest-diag.ps1')
      const diskSh = fs.readFileSync(repoShPath, 'utf8')
      const diskPs1 = fs.readFileSync(repoPs1Path, 'utf8')
      expect(EMBEDDED_LINUX_GUEST_DIAG_SH).toBe(diskSh)
      expect(EMBEDDED_WINDOWS_GUEST_DIAG_PS1).toBe(diskPs1)

      for (const key of [
        'default_gpu_accel_ok',
        'gpu_accel_api_vulkan',
        'gpu_accel_api_opengl',
        'gpu_accel_egl_ok',
        'gpu_accel_browser_policy_ok',
        'gpu_accel_software_fallback',
        'gpu_accel_mode',
        'linux_mesa_override_absent'
      ]) {
        expect(diskSh).toContain(key)
      }
      for (const key of [
        'default_gpu_accel_ok',
        'gpu_accel_mode',
        'wddm_pci_device_ok',
        'wddm_driver_version_major',
        'gpu_accel_api_d3d11',
        'gpu_accel_api_opengl',
        'gpu_accel_api_d3d12',
        'gpu_accel_api_vulkan',
        'wddm_allowlist_restricting_defaults',
        'gpu_accel_software_fallback'
      ]) {
        expect(diskPs1).toContain(key)
      }
      // Regression checks (#773/#774): DCH WDDM 2.0 FeatureScore=0xD1, 4th REG_MULTI_SZ D3D12 slot, and DriverStore %13% DLL signing
      expect(diskPs1).toContain('$fsVal -le 0xD1')
      expect(diskPs1).not.toContain('$fsVal -le 0xD0')
      expect(diskPs1).toContain('UserModeDriverNameWow')
      expect(diskPs1).toContain('OpenGLDriverNameWow')
      expect(diskPs1).toContain('Resolve-HeliosDllPath')
      expect(diskPs1).toContain('DriverStore\\FileRepository\\helios_kmd.inf_*')
      expect(diskPs1).toContain('-RegisteredPath64 $umd12RegPath64 -RegisteredPath32 $umd12RegPath32')
    })

    test('L5-GPU-01 SKIPs cleanly when VM has gpu_mode=none or is stopped', async () => {
      const noGpuVm = {
        ...winVm,
        configuration: { ...winVm.configuration!, gpuMode: 'none' }
      }
      const noGpuChecks = await collectL5Guest(noGpuVm, {}, null)
      const noGpuCheck = noGpuChecks.find(c => c.id === 'L5-GPU-01')
      expect(noGpuCheck?.status).toBe('skip')
      expect(noGpuCheck?.evidence.gpu_mode).toBe('none')

      const stoppedVm = { ...linuxVm, status: 'stopped' }
      const stoppedChecks = await collectL5Guest(stoppedVm, {}, null)
      const stoppedCheck = stoppedChecks.find(c => c.id === 'L5-GPU-01')
      expect(stoppedCheck?.status).toBe('skip')
      expect(stoppedCheck?.evidence.vm_running).toBe(false)
    })

    test('Linux Zink default GPU acceleration: PASS, missing browser policy WARN, and llvmpipe FAIL + RC-13', async () => {
      const correlator = new DiagnosticCorrelator()

      // 1. Linux Zink PASS
      const passChecks = await collectL5Guest(linuxVm, {
        offlineGuestDiag: {
          vmId: linuxVm.vmId,
          os: 'linux',
          osVersion: 'ubuntu-6.14.0',
          checksCount: 10,
          uploadedAtIso: '2026-12-30T00:00:00.000Z',
          expiresAtMs: Date.now() + 60_000,
          expiresAtIso: '2026-12-30T00:15:00.000Z',
          checks: {
            default_gpu_accel_ok: true,
            gpu_accel_mode: 'helios-zink',
            gpu_accel_api_vulkan: true,
            gpu_accel_api_opengl: true,
            gpu_accel_egl_ok: true,
            gpu_accel_browser_policy_ok: true,
            gpu_accel_software_fallback: false,
            linux_mesa_override_absent: true,
            linux_vk_renderer: 'NVIDIA RTX A5000',
            linux_gl_renderer: 'zink Vulkan 1.3(NVIDIA RTX A5000)'
          }
        }
      }, null)
      const l5Pass = passChecks.find(c => c.id === 'L5-GPU-01')
      expect(l5Pass?.status).toBe('pass')
      expect(l5Pass?.evidence.gpu_accel_mode).toBe('helios-zink')
      expect(correlator.correlate([l5Pass!]).rootCauses.find(r => r.id === 'RC-13')).toBeUndefined()

      // 2. Linux missing browser policy -> WARN + RC-13 warning
      const warnChecks = await collectL5Guest(linuxVm, {
        offlineGuestDiag: {
          vmId: linuxVm.vmId,
          os: 'linux',
          osVersion: 'ubuntu-6.14.0',
          checksCount: 10,
          uploadedAtIso: '2026-12-30T00:00:00.000Z',
          expiresAtMs: Date.now() + 60_000,
          expiresAtIso: '2026-12-30T00:15:00.000Z',
          checks: {
            default_gpu_accel_ok: false,
            gpu_accel_mode: 'helios-zink',
            gpu_accel_api_vulkan: true,
            gpu_accel_api_opengl: true,
            gpu_accel_egl_ok: true,
            gpu_accel_browser_policy_ok: false,
            gpu_accel_software_fallback: false,
            linux_mesa_override_absent: true,
            linux_vk_renderer: 'NVIDIA RTX A5000',
            linux_gl_renderer: 'zink Vulkan 1.3(NVIDIA RTX A5000)'
          }
        }
      }, null)
      const l5Warn = warnChecks.find(c => c.id === 'L5-GPU-01')
      expect(l5Warn?.status).toBe('warn')
      const rcWarn = correlator.correlate([l5Warn!]).rootCauses.find(r => r.id === 'RC-13')
      expect(rcWarn?.severity).toBe('warning')
      expect(rcWarn?.recommendedAction).toContain('install-helios-guest.sh')

      // 3. Linux llvmpipe software fallback -> FAIL + RC-13 critical + Bottleneck critical_bottleneck
      const failChecks = await collectL5Guest(linuxVm, {
        offlineGuestDiag: {
          vmId: linuxVm.vmId,
          os: 'linux',
          osVersion: 'ubuntu-6.14.0',
          checksCount: 10,
          uploadedAtIso: '2026-12-30T00:00:00.000Z',
          expiresAtMs: Date.now() + 60_000,
          expiresAtIso: '2026-12-30T00:15:00.000Z',
          checks: {
            default_gpu_accel_ok: false,
            gpu_accel_mode: 'software',
            gpu_accel_api_vulkan: false,
            gpu_accel_api_opengl: false,
            gpu_accel_egl_ok: false,
            gpu_accel_browser_policy_ok: false,
            gpu_accel_software_fallback: true,
            linux_mesa_override_absent: true,
            linux_vk_renderer: 'llvmpipe (LLVM 19.1.0)',
            linux_gl_renderer: 'llvmpipe (LLVM 19.1.0)'
          }
        }
      }, null)
      const l5Fail = failChecks.find(c => c.id === 'L5-GPU-01')
      expect(l5Fail?.status).toBe('fail')
      const rcFail = correlator.correlate([l5Fail!]).rootCauses.find(r => r.id === 'RC-13')
      expect(rcFail?.severity).toBe('critical')
      const bnk = synthesizeGpuBottleneckFromChecks(linuxVm, [l5Fail!])
      const s1 = bnk.stages.find(s => s.id === 'guest_api_routing')
      expect(s1?.status).toBe('critical_bottleneck')
      expect(s1?.metrics.default_gpu_accel_ok).toBe(false)
      expect(s1?.metrics.gpu_accel_mode).toBe('software')
    })

    test('Windows WDDM 2.x PASS, legacy-vk-only WARN, UmdAllowList WARN, and BasicRender/Code 43 FAIL + RC-13', async () => {
      const correlator = new DiagnosticCorrelator()
      const mkOff = (checks: Record<string, string | number | boolean>) => ({
        vmId: winVm.vmId,
        os: 'windows',
        osVersion: '10.0.26100',
        checksCount: Object.keys(checks).length,
        uploadedAtIso: '2026-12-30T00:00:00.000Z',
        expiresAtMs: Date.now() + 60_000,
        expiresAtIso: '2026-12-30T00:15:00.000Z',
        checks
      })

      // 1. Windows WDDM 2.x PASS
      const passChecks = await collectL5Guest(winVm, {
        offlineGuestDiag: mkOff({
          default_gpu_accel_ok: true,
          gpu_accel_mode: 'helios-wddm2',
          wddm_pci_device_ok: true,
          wddm_driver_version_major: 2,
          gpu_accel_api_d3d11: true,
          gpu_accel_api_opengl: true,
          gpu_accel_api_d3d12: true,
          gpu_accel_api_vulkan: true,
          wddm_allowlist_restricting_defaults: false,
          gpu_accel_software_fallback: false,
          helios_kmd_driver: 'helios_kmd.sys',
          tdr_4101_count: 0,
          minidump_count: 0
        })
      }, null)
      expect(passChecks.find(c => c.id === 'L5-GPU-01')?.status).toBe('pass')

      // 2. Windows legacy Vulkan-only WARN
      const legacyChecks = await collectL5Guest(winVm, {
        offlineGuestDiag: mkOff({
          default_gpu_accel_ok: false,
          gpu_accel_mode: 'legacy-vk-only',
          wddm_pci_device_ok: false,
          wddm_driver_version_major: 0,
          gpu_accel_api_d3d11: false,
          gpu_accel_api_opengl: false,
          gpu_accel_api_d3d12: false,
          gpu_accel_api_vulkan: true,
          wddm_allowlist_restricting_defaults: false,
          gpu_accel_software_fallback: false
        })
      }, null)
      const l5Legacy = legacyChecks.find(c => c.id === 'L5-GPU-01')
      expect(l5Legacy?.status).toBe('warn')
      const rcLegacy = correlator.correlate([l5Legacy!]).rootCauses.find(r => r.id === 'RC-13')
      expect(rcLegacy?.severity).toBe('warning')
      expect(rcLegacy?.recommendedAction).toContain('install-helios-guest.ps1 -WddmMode')

      // 3. Windows UmdAllowList restricting defaults WARN + Bottleneck watch
      const allowlistChecks = await collectL5Guest(winVm, {
        offlineGuestDiag: mkOff({
          default_gpu_accel_ok: false,
          gpu_accel_mode: 'helios-wddm2',
          wddm_pci_device_ok: true,
          wddm_driver_version_major: 2,
          gpu_accel_api_d3d11: true,
          gpu_accel_api_opengl: true,
          gpu_accel_api_d3d12: true,
          gpu_accel_api_vulkan: true,
          wddm_allowlist_restricting_defaults: true,
          gpu_accel_software_fallback: false,
          helios_kmd_driver: 'helios_kmd.sys'
        })
      }, null)
      const l5Allow = allowlistChecks.find(c => c.id === 'L5-GPU-01')
      expect(l5Allow?.status).toBe('warn')
      const rcAllow = correlator.correlate([l5Allow!]).rootCauses.find(r => r.id === 'RC-13')
      expect(rcAllow?.severity).toBe('warning')
      expect(rcAllow?.recommendedAction).toContain('UmdAllowList')
      const bnkAllow = synthesizeGpuBottleneckFromChecks(winVm, allowlistChecks)
      expect(bnkAllow.stages.find(s => s.id === 'guest_api_routing')?.status).toBe('watch')

      // 4. Windows BasicRender / Code 43 FAIL + RC-13 critical
      const failChecks = await collectL5Guest(winVm, {
        offlineGuestDiag: mkOff({
          default_gpu_accel_ok: false,
          gpu_accel_mode: 'software',
          wddm_pci_device_ok: false,
          wddm_driver_version_major: 0,
          gpu_accel_api_d3d11: false,
          gpu_accel_api_opengl: false,
          gpu_accel_api_d3d12: false,
          gpu_accel_api_vulkan: false,
          wddm_allowlist_restricting_defaults: false,
          gpu_accel_software_fallback: true,
          helios_kmd_driver: 'basicdisplay.sys',
          dxdiag_d3d_accel: 'disabled'
        })
      }, null)
      const l5WinFail = failChecks.find(c => c.id === 'L5-GPU-01')
      expect(l5WinFail?.status).toBe('fail')
      const rcWinFail = correlator.correlate([l5WinFail!]).rootCauses.find(r => r.id === 'RC-13')
      expect(rcWinFail?.severity).toBe('critical')
    })

    test('DiagnosticBundleService allowlists all L5-GPU-01 Zero-PII keys with 0 canary hits and renders Markdown summary', async () => {
      const svc = new DiagnosticBundleService({
        minRunIntervalMs: 0,
        disableDebugStatePersistence: true,
        collectors: {
          L1: makePassCollector('L1', 'L1-OS-01'),
          L2: makePassCollector('L2', 'L2-VMM-01'),
          L3: makePassCollector('L3', 'L3-HOST-01'),
          L4: makePassCollector('L4', 'L4-HOST-01'),
          L5: (vm, opts) => collectL5Guest(vm, opts, null),
          L6: makePassCollector('L6', 'L6-DB-01')
        }
      })
      try {
        const stored = svc.storeOfflineGuestDiag(linuxVm, {
          schema_version: 'infinibay.guest-diag.v1',
          os: 'linux',
          os_version: 'ubuntu-6.14.0',
          generated_utc: '2026-12-30',
          checks: {
            infiniservice_state: 'running',
            helios_agent_state: 'running',
            helios_shm_driver: 'helios_shm',
            helios_shm_loaded: true,
            khronos_reg_ok: true,
            default_gpu_accel_ok: true,
            gpu_accel_mode: 'helios-zink',
            gpu_accel_api_vulkan: true,
            gpu_accel_api_opengl: true,
            gpu_accel_egl_ok: true,
            gpu_accel_browser_policy_ok: true,
            gpu_accel_software_fallback: false,
            linux_mesa_override_absent: true,
            linux_vk_renderer: 'NVIDIA RTX A5000',
            linux_gl_renderer: 'zink Vulkan 1.3(NVIDIA RTX A5000)',
            linux_zink_active: true,
            linux_helios_icd_ok: true
          }
        })
        expect(stored.accepted).toBe(true)
        expect(stored.canaryGate.passed).toBe(true)
        expect(stored.canaryGate.hitsCount).toBe(0)
        expect(stored.checksMergedCount).toBe(17)

        const run = await svc.runDiagnostics(linuxVm, 'admin-1', { bypassRateLimit: true })
        expect(run.canaryGate.passed).toBe(true)
        expect(run.canaryGate.hitsCount).toBe(0)
        const l5Gpu = run.layers.find(l => l.layer === 'L5')?.checks.find(c => c.id === 'L5-GPU-01')
        expect(l5Gpu?.status).toBe('pass')
        expect(l5Gpu?.evidence.default_gpu_accel_ok).toBe(true)
        expect(run.summaryMarkdown).toContain('Default GPU Acceleration (`L5-GPU-01`)')
        expect(run.summaryMarkdown).toContain('`helios-zink`')
      } finally {
        svc.dispose()
      }
    })
  })

  describe('WDDM / Helios Quarantine & Zero-PII Black-Frame Self-Diagnostics (L3-SHM-01, L3-WDDM-01, L6-IGPU-03, RC-14, RC-15)', () => {
    function buildMinimalPng (width: number, height: number, colorType: 2 | 6, fill: (x: number, y: number) => [number, number, number, number], filterType: 0 | 1 = 0): Buffer {
      const bpp = colorType === 6 ? 4 : 3
      const stride = width * bpp
      const raw = Buffer.alloc((stride + 1) * height)
      for (let y = 0; y < height; y++) {
        const rowOff = y * (stride + 1)
        raw[rowOff] = filterType
        const plain = Buffer.alloc(stride)
        for (let x = 0; x < width; x++) {
          const [r, g, b, a] = fill(x, y)
          plain[x * bpp] = r
          plain[x * bpp + 1] = g
          plain[x * bpp + 2] = b
          if (bpp === 4) plain[x * bpp + 3] = a
        }
        for (let i = 0; i < stride; i++) {
          if (filterType === 1) {
            const left = i >= bpp ? plain[i - bpp] : 0
            raw[rowOff + 1 + i] = (plain[i] - left) & 0xff
          } else {
            raw[rowOff + 1 + i] = plain[i]
          }
        }
      }
      const idat = zlib.deflateSync(raw)
      const makeChunk = (type: string, data: Buffer): Buffer => {
        const len = Buffer.alloc(4)
        len.writeUInt32BE(data.length, 0)
        const ty = Buffer.from(type, 'ascii')
        const crc = Buffer.alloc(4) // analyzer validates chunk structure + zlib Adler32
        return Buffer.concat([len, ty, data, crc])
      }
      const ihdr = Buffer.alloc(13)
      ihdr.writeUInt32BE(width, 0)
      ihdr.writeUInt32BE(height, 4)
      ihdr[8] = 8 // 8-bit depth
      ihdr[9] = colorType
      ihdr[10] = 0
      ihdr[11] = 0
      ihdr[12] = 0
      const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
      return Buffer.concat([sig, makeChunk('IHDR', ihdr), makeChunk('IDAT', idat), makeChunk('IEND', Buffer.alloc(0))])
    }

    test('analyzePngFrameLumaZeroPii flags solid-black PNGs and passes rendered desktop PNGs (both None & Sub filters)', () => {
      const blackPng = buildMinimalPng(16, 16, 6, () => [0, 0, 0, 255], 0)
      const blackStats = analyzePngFrameLumaZeroPii(blackPng)
      expect(blackStats).not.toBeNull()
      expect(blackStats?.width).toBe(16)
      expect(blackStats?.height).toBe(16)
      expect(blackStats?.meanLuma).toBe(0)
      expect(blackStats?.nonBlackPct).toBe(0)
      expect(blackStats?.allBlackFrame).toBe(true)

      const brightPng = buildMinimalPng(16, 16, 2, (x, y) => [(x * 16) & 0xff, 120, (y * 16) & 0xff, 255], 1)
      const brightStats = analyzePngFrameLumaZeroPii(brightPng)
      expect(brightStats).not.toBeNull()
      expect(brightStats?.allBlackFrame).toBe(false)
      expect((brightStats?.meanLuma ?? 0) > 50).toBe(true)
      expect(brightStats?.nonBlackPct).toBe(100)

      expect(analyzePngFrameLumaZeroPii(Buffer.from('not a png'))).toBeNull()
    })

    test('parseHeliosShmHeader parses Q0..Q15 (including Q14) without truncating at Q7', () => {
      const buf = Buffer.alloc(16384)
      buf.writeUInt32LE(HELIOS_SHM_MAGIC_U32, SB_OFF_MAGIC)
      buf.writeUInt32LE(1, 0x0004)
      buf.writeBigUInt64LE(BigInt(64 * 1024 * 1024), 0x0008)
      buf.writeUInt32LE(16, SB_OFF_QUEUE_COUNT) // queue_count = 16
      buf.writeUInt32LE(512, 0x001c) // queue_ctrl_stride = 512
      buf.writeBigUInt64LE(BigInt(HSB_DEFAULT_BASE), 0x0020)
      buf.writeBigUInt64LE(BigInt(0x2000), 0x0030)
      buf.writeUInt32LE(2, SB_OFF_HOST_STATE) // host_state = ACTIVE
      buf.writeUInt32LE(2, SB_OFF_GUEST_STATE) // guest_state = ACTIVE
      // Populate Q14 with pending cmd bytes (0x2000 + 14 * 512 = 0x3C00)
      const q14Base = 0x2000 + 14 * 512
      buf.writeBigUInt64LE(BigInt(4096), q14Base + QPC_OFF_CMD_HEAD) // cmd_head
      buf.writeBigUInt64LE(BigInt(1024), q14Base + QPC_OFF_CMD_TAIL) // cmd_tail

      const snap = parseHeliosShmHeader(buf)
      expect(snap.magicOk).toBe(true)
      expect(snap.queues.length).toBe(16)
      expect(snap.queues[14].queueId).toBe(14)
      expect(snap.queues[14].cmdPendingBytes).toBe(3072)
    })

    test('DiagnosticCorrelator emits RC-14 for quarantined/stalled SHM queues and RC-15 for all-black / zero-draw WDDM frames', () => {
      const correlator = new DiagnosticCorrelator()

      const l3ShmQuarantined: DiagnosticCheckResult = {
        id: 'L3-SHM-01',
        layer: 'L3',
        title: 'Helios SHM Superblock, Handshake & Q0..Q15 Ring State',
        status: 'fail',
        severity: 'critical',
        summary: 'Helios SHM anomaly: quarantined_queues=[2,14], stuck_queues=[14].',
        evidence: {
          host_state: 2,
          guest_state: 2,
          faulted_queues_mask: 16388,
          quarantined_queue_count: 2,
          quarantined_queues: '2,14',
          stuck_queue_count: 1,
          stuck_queues: '14',
          q0_cmd_stuck: false
        },
        durationMs: 52
      }
      const l3WddmZeroDraw: DiagnosticCheckResult = {
        id: 'L3-WDDM-01',
        layer: 'L3',
        title: 'Helios WDDM 2.x KMD Scanout, VSync & Fence Telemetry (CL3 0x10C0)',
        status: 'warn',
        severity: 'warning',
        summary: 'WDDM 2.x KMD presenting (presents=42) with 0 host GPU draws executed.',
        evidence: {
          wddm_active: true,
          kmd_active_primary_surface_id: HPRS_PERSISTENT_DESKTOP_SURFACE_ID,
          wddm_presents_executed: 42,
          draws_executed: 0,
          shaders_created: 0,
          zero_draw_wddm_present: true
        },
        durationMs: 1
      }
      const l6BlackThumb: DiagnosticCheckResult = {
        id: 'L6-IGPU-03',
        layer: 'L6',
        title: 'InfiniGPU Thumbnail Endpoint Probe (Zeroized In-RAM)',
        status: 'warn',
        severity: 'warning',
        summary: '/thumbnail returned a solid-black frame (1280x720, mean_luma=0, non_black=0%, buffer zeroized in RAM).',
        evidence: {
          http_status: 200,
          magic_format: 'png',
          frame_width: 1280,
          frame_height: 720,
          frame_mean_luma: 0,
          frame_non_black_pct: 0,
          all_black_frame: true,
          buffer_zeroized: true
        },
        durationMs: 15
      }

      const corr = correlator.correlate([l3ShmQuarantined, l3WddmZeroDraw, l6BlackThumb])
      const rc14 = corr.rootCauses.find(r => r.id === 'RC-14')
      const rc15 = corr.rootCauses.find(r => r.id === 'RC-15')
      expect(rc14).toBeDefined()
      expect(rc14?.severity).toBe('critical')
      expect(rc14?.title).toContain('2,14')
      expect(rc15).toBeDefined()
      expect(rc15?.severity).toBe('critical')
      expect(rc15?.title).toContain('all-black')
      expect(rc15?.title).toContain('draws=0')

      // Standalone black frame without WDDM/SHM fault is a warning
      const corrStandalone = correlator.correlate([l6BlackThumb])
      expect(corrStandalone.rootCauses.find(r => r.id === 'RC-15')?.severity).toBe('warning')
    })

    test('collectL3Helios & collectL6ControlPlane surface quarantined queues, zero-draw WDDM, and all-black PNG end-to-end with 0 canary hits', async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'infinibay-diag-l3l6-'))
      const shmFile = path.join(tmpDir, 'vm-quarantine-1.shm')
      const buf = Buffer.alloc(16384)
      buf.writeUInt32LE(HELIOS_SHM_MAGIC_U32, SB_OFF_MAGIC)
      buf.writeUInt32LE(1, 0x0004)
      buf.writeBigUInt64LE(BigInt(64 * 1024 * 1024), 0x0008)
      buf.writeUInt32LE(16, SB_OFF_QUEUE_COUNT)
      buf.writeUInt32LE(512, 0x001c)
      buf.writeBigUInt64LE(BigInt(HSB_DEFAULT_BASE), 0x0020)
      buf.writeBigUInt64LE(BigInt(0x2000), 0x0030)
      buf.writeUInt32LE(2, SB_OFF_HOST_STATE)
      buf.writeUInt32LE(2, SB_OFF_GUEST_STATE)
      buf.writeBigUInt64LE(BigInt(12), HSB_DEFAULT_BASE + HSB_OFF_KMD_FENCE_COMPLETED)
      buf.writeBigUInt64LE(BigInt(100), HSB_DEFAULT_BASE + HSB_OFF_KMD_VSYNC_SEQ)
      buf.writeUInt32LE(HPRS_PERSISTENT_DESKTOP_SURFACE_ID, HSB_DEFAULT_BASE + HSB_OFF_KMD_ACTIVE_PRIMARY_SURFACE_ID)
      buf.writeBigUInt64LE(BigInt(15), HSB_DEFAULT_BASE + HSB_OFF_KMD_ACTIVE_PRESENT_ID)
      fs.writeFileSync(shmFile, buf)

      const blackPng = buildMinimalPng(16, 16, 6, () => [0, 0, 0, 255], 0)
      const origFetch = global.fetch
      const origHeliosUrl = process.env.HELIOS_HOST_HTTP_URL
      const origInfiniUrl = process.env.INFINIGPU_HOST_HTTP_URL
      process.env.HELIOS_HOST_HTTP_URL = 'http://127.0.0.1:19454'
      process.env.INFINIGPU_HOST_HTTP_URL = 'http://127.0.0.1:19444'

      global.fetch = (async (input: string | URL | Request) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
        if (url.endsWith('/v1/health')) {
          return new Response(JSON.stringify({ status: 'ok', gpu_count: 1 }), { status: 200, headers: { 'content-type': 'application/json' } })
        }
        if (url.endsWith('/v1/gpus')) {
          return new Response(JSON.stringify([{ gpu_index: 0, device_name: 'RTX A5000' }]), { status: 200, headers: { 'content-type': 'application/json' } })
        }
        if (url.endsWith('/v1/vms')) {
          return new Response(JSON.stringify([{
            vm_id: 'vm-quarantine-1',
            faulted_queues_mask: 16388,
            draws_executed: 0,
            shaders_created: 0,
            wddm_presents_executed: 25
          }]), { status: 200, headers: { 'content-type': 'application/json' } })
        }
        if (url.includes('/thumbnail')) {
          return new Response(new Uint8Array(blackPng), { status: 200, headers: { 'content-type': 'image/png' } })
        }
        return new Response(JSON.stringify({}), { status: 404 })
      }) as typeof fetch

      try {
        const testVm: DiagnosticVmContext = {
          vmId: 'vm-quarantine-1',
          internalName: 'vm-quarantine-1',
          vmName: 'Win11 Test',
          status: 'running',
          os: 'windows11',
          cpuCores: 8,
          ramGB: 16,
          diskSizeGB: 120,
          userId: null,
          ownerEmail: null,
          ownerName: null,
          nodeId: 'node-1',
          nodeName: 'node-1',
          departmentId: null,
          departmentName: null,
          configuration: {
            graphicProtocol: 'infinigpu',
            graphicPort: 9443,
            gpuMode: 'shared',
            gpuRenderNode: null,
            gpuVramMinMb: 2048,
            gpuVramMaxMb: 10240,
            qmpSocketPath: null,
            qemuPid: null,
            setupComplete: true,
            secureboot: false,
            uefiFirmware: 'ovmf',
            enableAudio: true,
            enableUsbTablet: true
          }
        }
        const l3Checks = await collectL3Helios(testVm, {
          includeActiveProbes: false,
          sharedState: { heliosShmPath: shmFile }
        })
        const l3Shm = l3Checks.find(c => c.id === 'L3-SHM-01')
        const l3Wddm = l3Checks.find(c => c.id === 'L3-WDDM-01')
        expect(l3Shm?.status).toBe('fail')
        expect(l3Shm?.evidence.faulted_queues_mask).toBe(16388)
        expect(l3Shm?.evidence.quarantined_queues).toBe('2,14')
        expect(l3Wddm?.status).toBe('warn')
        expect(l3Wddm?.evidence.zero_draw_wddm_present).toBe(true)

        const l6Checks = await collectL6ControlPlane(testVm, {})
        const l6Thumb = l6Checks.find(c => c.id === 'L6-IGPU-03')
        expect(l6Thumb?.status).toBe('warn')
        expect(l6Thumb?.evidence.all_black_frame).toBe(true)
        expect(l6Thumb?.evidence.buffer_zeroized).toBe(true)
      } finally {
        global.fetch = origFetch
        if (origHeliosUrl === undefined) delete process.env.HELIOS_HOST_HTTP_URL
        else process.env.HELIOS_HOST_HTTP_URL = origHeliosUrl
        if (origInfiniUrl === undefined) delete process.env.INFINIGPU_HOST_HTTP_URL
        else process.env.INFINIGPU_HOST_HTTP_URL = origInfiniUrl
        fs.rmSync(tmpDir, { recursive: true, force: true })
      }
    })

    test('L3-WDDM-01 passes cleanly on an idle desktop with vsyncSeq > 0, draws > 0, and zero 50ms delta', async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'infinibay-diag-idle-'))
      const shmFile = path.join(tmpDir, 'vm-idle-desktop.shm')
      const buf = Buffer.alloc(16384)
      buf.writeUInt32LE(HELIOS_SHM_MAGIC_U32, SB_OFF_MAGIC)
      buf.writeUInt32LE(1, 0x0004)
      buf.writeBigUInt64LE(BigInt(64 * 1024 * 1024), 0x0008)
      buf.writeUInt32LE(16, SB_OFF_QUEUE_COUNT)
      buf.writeUInt32LE(512, 0x001c)
      buf.writeBigUInt64LE(BigInt(HSB_DEFAULT_BASE), 0x0020)
      buf.writeBigUInt64LE(BigInt(0x2000), 0x0030)
      buf.writeUInt32LE(2, SB_OFF_HOST_STATE)
      buf.writeUInt32LE(2, SB_OFF_GUEST_STATE)
      buf.writeBigUInt64LE(BigInt(420), HSB_DEFAULT_BASE + HSB_OFF_KMD_FENCE_COMPLETED)
      buf.writeBigUInt64LE(BigInt(1200), HSB_DEFAULT_BASE + HSB_OFF_KMD_VSYNC_SEQ)
      buf.writeUInt32LE(HPRS_PERSISTENT_DESKTOP_SURFACE_ID, HSB_DEFAULT_BASE + HSB_OFF_KMD_ACTIVE_PRIMARY_SURFACE_ID)
      buf.writeBigUInt64LE(BigInt(114), HSB_DEFAULT_BASE + HSB_OFF_KMD_ACTIVE_PRESENT_ID)
      fs.writeFileSync(shmFile, buf)

      const origFetch = global.fetch
      const origHeliosUrl = process.env.HELIOS_HOST_HTTP_URL
      process.env.HELIOS_HOST_HTTP_URL = 'http://127.0.0.1:19454'
      global.fetch = (async (input: string | URL | Request) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
        if (url.endsWith('/v1/health')) {
          return new Response(JSON.stringify({ status: 'ok', gpu_count: 1 }), { status: 200, headers: { 'content-type': 'application/json' } })
        }
        if (url.endsWith('/v1/gpus')) {
          return new Response(JSON.stringify([{ gpu_index: 0, device_name: 'RTX A5000' }]), { status: 200, headers: { 'content-type': 'application/json' } })
        }
        if (url.endsWith('/v1/vms')) {
          return new Response(JSON.stringify([{
            vm_id: 'vm-idle-desktop',
            faulted_queues_mask: 0,
            draws_executed: 1960,
            shaders_created: 18,
            wddm_presents_executed: 114
          }]), { status: 200, headers: { 'content-type': 'application/json' } })
        }
        return new Response(JSON.stringify({}), { status: 404 })
      }) as typeof fetch

      try {
        const idleVm: DiagnosticVmContext = {
          ...SAMPLE_VM,
          vmId: 'vm-idle-desktop',
          internalName: 'vm-idle-desktop',
          os: 'windows11'
        }
        const l3Checks = await collectL3Helios(idleVm, {
          includeActiveProbes: false,
          sharedState: { heliosShmPath: shmFile }
        })
        const l3Wddm = l3Checks.find(c => c.id === 'L3-WDDM-01')
        expect(l3Wddm?.status).toBe('pass')
        expect(l3Wddm?.evidence.zero_draw_wddm_present).toBe(false)
        expect(l3Wddm?.evidence.kmd_vsync_seq).toBe(1200)
      } finally {
        global.fetch = origFetch
        if (origHeliosUrl === undefined) delete process.env.HELIOS_HOST_HTTP_URL
        else process.env.HELIOS_HOST_HTTP_URL = origHeliosUrl
        fs.rmSync(tmpDir, { recursive: true, force: true })
      }
    })

    test('L2-BOOT-01 detects virtio-win.iso in INFINIBAY_ISO_PERMANENT_DIR (/opt/infinibay/iso/permanent)', async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'infinibay-l2-iso-'))
      const fakeVirtio = path.join(tmpDir, 'virtio-win.iso')
      const fakeUefi = path.join(tmpDir, 'OVMF_CODE.fd')
      fs.writeFileSync(fakeVirtio, 'ISO')
      fs.writeFileSync(fakeUefi, 'UEFI')

      const origPerm = process.env.INFINIBAY_ISO_PERMANENT_DIR
      const origVirtio = process.env.VIRTIO_WIN_ISO_PATH
      process.env.INFINIBAY_ISO_PERMANENT_DIR = tmpDir
      delete process.env.VIRTIO_WIN_ISO_PATH
      try {
        const winVm: DiagnosticVmContext = {
          ...SAMPLE_VM,
          os: 'windows11',
          configuration: {
            graphicProtocol: 'infinigpu',
            graphicPort: 9443,
            gpuMode: 'shared',
            gpuRenderNode: null,
            gpuVramMinMb: 2048,
            gpuVramMaxMb: 10240,
            qmpSocketPath: null,
            qemuPid: null,
            setupComplete: true,
            secureboot: false,
            uefiFirmware: fakeUefi,
            enableAudio: true,
            enableUsbTablet: true
          }
        }
        const l2Checks = await collectL2Vmm(winVm, {})
        const boot = l2Checks.find(c => c.id === 'L2-BOOT-01')
        expect(boot).toBeDefined()
        expect(boot?.evidence.virtio_win_iso_readable).toBe(true)
        expect(boot?.status).toBe('pass')
      } finally {
        if (origPerm === undefined) delete process.env.INFINIBAY_ISO_PERMANENT_DIR
        else process.env.INFINIBAY_ISO_PERMANENT_DIR = origPerm
        if (origVirtio === undefined) delete process.env.VIRTIO_WIN_ISO_PATH
        else process.env.VIRTIO_WIN_ISO_PATH = origVirtio
        fs.rmSync(tmpDir, { recursive: true, force: true })
      }
    })

    test('EMBEDDED_WINDOWS_GUEST_DIAG_PS1 is BOM-free pure ASCII so PowerShell 5.1 [scriptblock]::Create() parses cleanly', () => {
      expect(EMBEDDED_WINDOWS_GUEST_DIAG_PS1.startsWith('\uFEFF')).toBe(false)
      expect(EMBEDDED_WINDOWS_GUEST_DIAG_PS1.startsWith('<#')).toBe(true)
      expect(/[^\x00-\x7F]/.test(EMBEDDED_WINDOWS_GUEST_DIAG_PS1)).toBe(false)
    })

    test('L3-SHM-01 fails CRITICAL and correlates into RC-14/RC-15 when helios-host reports context pool exhaustion', async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'infinibay-l3-ctxcap-'))
      const shmPath = path.join(tmpDir, 'vm-ctxcap.shm')
      const buf = Buffer.alloc(16384, 0)
      buf.writeUInt32LE(0x534f4c48, 0x0000)
      buf.writeUInt32LE(2, 0x0004)
      buf.writeBigUInt64LE(BigInt(256 * 1024 * 1024), 0x0008)
      buf.writeUInt32LE(16, 0x0018)
      buf.writeUInt32LE(512, 0x001c)
      buf.writeBigUInt64LE(BigInt(0x1000), 0x0020)
      buf.writeBigUInt64LE(BigInt(0x2000), 0x0030)
      buf.writeUInt32LE(2, 0x0080)
      buf.writeUInt32LE(2, 0x00c0)
      buf.writeUInt32LE(0x0178, 0x10dc)
      buf.writeBigUInt64LE(BigInt(5700), 0x10e0)
      buf.writeBigUInt64LE(BigInt(15221), 0x10d0)
      fs.writeFileSync(shmPath, buf)

      const origFetch = global.fetch
      const origHeliosUrl = process.env.HELIOS_HOST_HTTP_URL
      process.env.HELIOS_HOST_HTTP_URL = 'http://127.0.0.1:19454'
      global.fetch = (async (url: string | URL) => {
        const u = String(url)
        if (u.endsWith('/v1/health')) {
          return { ok: true, status: 200, text: async () => JSON.stringify({ status: 'ok', gpu_count: 1, active_vms: 1 }) } as Response
        }
        if (u.endsWith('/v1/gpus')) {
          return { ok: true, status: 200, text: async () => JSON.stringify([{ gpu_index: 0, device_name: 'RTX A5000' }]) } as Response
        }
        if (u.endsWith('/v1/vms')) {
          return {
            ok: true,
            status: 200,
            text: async () => JSON.stringify([{
              vm_id: SAMPLE_VM.vmId,
              faulted_queues_mask: 0,
              draws_executed: 5605,
              shaders_created: 32,
              wddm_presents_executed: 5718,
              active_contexts: 64,
              max_contexts: 64,
              context_cap_rejections: 3
            }])
          } as Response
        }
        return { ok: false, status: 404, text: async () => '' } as Response
      }) as typeof fetch

      try {
        const checks = await collectL3Helios(SAMPLE_VM, {
          includeActiveProbes: false,
          sharedState: { heliosShmPath: shmPath }
        })
        const l3Shm = checks.find(c => c.id === 'L3-SHM-01')
        expect(l3Shm).toBeDefined()
        expect(l3Shm?.status).toBe('fail')
        expect(l3Shm?.severity).toBe('critical')
        expect(l3Shm?.evidence.context_pool_exhausted).toBe(true)
        expect(l3Shm?.evidence.active_contexts).toBe(64)
        expect(l3Shm?.evidence.max_contexts).toBe(64)
        expect(l3Shm?.evidence.context_cap_rejections).toBe(3)

        const corr = new DiagnosticCorrelator().correlate([
          ...checks,
          {
            id: 'L6-IGPU-03',
            layer: 'L6',
            title: 'InfiniGPU Thumbnail Endpoint Probe',
            status: 'warn',
            severity: 'warning',
            summary: 'All-black frame',
            evidence: { all_black_frame: true, frame_mean_luma: 0, frame_non_black_pct: 0 },
            durationMs: 5
          }
        ])
        const rc14 = corr.rootCauses.find(r => r.id === 'RC-14')
        const rc15 = corr.rootCauses.find(r => r.id === 'RC-15')
        expect(rc14).toBeDefined()
        expect(rc14?.severity).toBe('critical')
        expect(rc14?.title).toContain('context pool exhausted')
        expect(rc15).toBeDefined()
        expect(rc15?.severity).toBe('critical')
      } finally {
        global.fetch = origFetch
        if (origHeliosUrl === undefined) delete process.env.HELIOS_HOST_HTTP_URL
        else process.env.HELIOS_HOST_HTTP_URL = origHeliosUrl
        fs.rmSync(tmpDir, { recursive: true, force: true })
      }
    })

    test('L5-GPU-01 + RC-16 flag high guest D3D11 SHM RPC flush latency (Bug G1)', async () => {
      const baseDiag = {
        vmId: SAMPLE_VM.vmId,
        os: 'windows' as const,
        osVersion: '10.0.26100',
        uploadedAtIso: new Date().toISOString(),
        expiresAtMs: Date.now() + 60_000,
        expiresAtIso: new Date(Date.now() + 60_000).toISOString(),
        checksCount: 13
      }
      const checksSlow = await collectL5Guest(SAMPLE_VM, {
        includeActiveProbes: false,
        offlineGuestDiag: {
          ...baseDiag,
          checks: {
            helios_kmd_driver: 'helios_kmd.sys',
            wddm_version: '2.0',
            wddm_pci_device_ok: true,
            wddm_driver_version_major: 2,
            wddm_allowlist_restricting_defaults: false,
            default_gpu_accel_ok: true,
            gpu_accel_mode: 'helios-wddm2',
            gpu_accel_api_d3d11: true,
            gpu_accel_api_opengl: true,
            gpu_accel_api_d3d12: true,
            gpu_accel_api_vulkan: true,
            gpu_accel_software_fallback: false,
            d3d11_rpc_flush_ms: 31.6
          }
        }
      })
      const l5Slow = checksSlow.find(c => c.id === 'L5-GPU-01')
      expect(l5Slow?.status).toBe('warn')
      expect(l5Slow?.evidence.d3d11_rpc_flush_ms).toBe(31.6)

      const corrSlow = new DiagnosticCorrelator().correlate(checksSlow)
      const rc16 = corrSlow.rootCauses.find(r => r.id === 'RC-16')
      expect(rc16).toBeDefined()
      expect(rc16?.severity).toBe('critical')
      expect(rc16?.title).toContain('31.6 ms/flush')

      const checksFast = await collectL5Guest(SAMPLE_VM, {
        includeActiveProbes: false,
        offlineGuestDiag: {
          ...baseDiag,
          checks: {
            helios_kmd_driver: 'helios_kmd.sys',
            wddm_version: '2.0',
            wddm_pci_device_ok: true,
            wddm_driver_version_major: 2,
            wddm_allowlist_restricting_defaults: false,
            default_gpu_accel_ok: true,
            gpu_accel_mode: 'helios-wddm2',
            gpu_accel_api_d3d11: true,
            gpu_accel_api_opengl: true,
            gpu_accel_api_d3d12: true,
            gpu_accel_api_vulkan: true,
            gpu_accel_software_fallback: false,
            d3d11_rpc_flush_ms: 0.13
          }
        }
      })
      const l5Fast = checksFast.find(c => c.id === 'L5-GPU-01')
      expect(l5Fast?.status).toBe('pass')
      expect(l5Fast?.evidence.d3d11_rpc_flush_ms).toBe(0.13)
      const corrFast = new DiagnosticCorrelator().correlate(checksFast)
      expect(corrFast.rootCauses.find(r => r.id === 'RC-16')).toBeUndefined()
    })

    test('L3-SHM-01 + RC-14 detect faulted_queues_mask=24576 (q=13,14) with faulted_queue_count and Zero-PII compliance', async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'infinibay-l3-q1314-'))
      const shmPath = path.join(tmpDir, 'vm-q1314.shm')
      const buf = Buffer.alloc(16384, 0)
      buf.writeUInt32LE(HELIOS_SHM_MAGIC_U32, SB_OFF_MAGIC)
      buf.writeUInt32LE(2, 0x0004)
      buf.writeBigUInt64LE(BigInt(256 * 1024 * 1024), 0x0008)
      buf.writeUInt32LE(16, SB_OFF_QUEUE_COUNT)
      buf.writeUInt32LE(QPC_DEFAULT_STRIDE, SB_OFF_QUEUE_CTRL_STRIDE)
      buf.writeBigUInt64LE(BigInt(HSB_DEFAULT_BASE), SB_OFF_STATUS_BLOCK_OFFSET)
      buf.writeBigUInt64LE(BigInt(QPC_DEFAULT_BASE), SB_OFF_QUEUE_TABLE_OFFSET)
      buf.writeUInt32LE(2, SB_OFF_HOST_STATE)
      buf.writeUInt32LE(2, SB_OFF_GUEST_STATE)
      fs.writeFileSync(shmPath, buf)

      const origFetch = global.fetch
      const origHeliosUrl = process.env.HELIOS_HOST_HTTP_URL
      process.env.HELIOS_HOST_HTTP_URL = 'http://127.0.0.1:19454'
      global.fetch = (async (input: string | URL | Request) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
        if (url.endsWith('/v1/health')) {
          return new Response(JSON.stringify({ status: 'ok', gpu_count: 1 }), { status: 200, headers: { 'content-type': 'application/json' } })
        }
        if (url.endsWith('/v1/gpus')) {
          return new Response(JSON.stringify([{ gpu_index: 0, device_name: 'Host GPU 0' }]), { status: 200, headers: { 'content-type': 'application/json' } })
        }
        if (url.endsWith('/v1/vms')) {
          return new Response(JSON.stringify([{
            vm_id: SAMPLE_VM.vmId,
            faulted_queues_mask: 24576, // (1 << 13) | (1 << 14) => q=13, q=14
            draws_executed: 1200,
            shaders_created: 16,
            wddm_presents_executed: 300
          }]), { status: 200, headers: { 'content-type': 'application/json' } })
        }
        return new Response(JSON.stringify({}), { status: 404 })
      }) as typeof fetch

      try {
        const checks = await collectL3Helios(SAMPLE_VM, {
          includeActiveProbes: false,
          sharedState: { heliosShmPath: shmPath }
        })
        const l3Shm = checks.find(c => c.id === 'L3-SHM-01')
        expect(l3Shm).toBeDefined()
        expect(l3Shm?.status).toBe('fail')
        expect(l3Shm?.severity).toBe('critical')
        expect(l3Shm?.evidence.faulted_queues_mask).toBe(24576)
        expect(l3Shm?.evidence.faulted_queue_count).toBe(2)
        expect(l3Shm?.evidence.quarantined_queues).toBe('13,14')

        const corr = new DiagnosticCorrelator().correlate(checks)
        const rc14 = corr.rootCauses.find(r => r.id === 'RC-14')
        expect(rc14).toBeDefined()
        expect(rc14?.severity).toBe('critical')
        expect(rc14?.title).toContain('13,14')
        expect(rc14?.summary).toMatch(/BulkArena|blank browser|Explorer\/DWM/i)
        expect(rc14?.evidence.faulted_queues_mask).toBe(24576)
        expect(rc14?.evidence.faulted_queue_count).toBe(2)
        expect(rc14?.evidence.quarantined_queues).toBe('13,14')

        // Zero-PII canary verification (no hostnames, IPs, emails, or local paths leaked)
        const scanner = new CanaryScanner({
          vmName: SAMPLE_VM.vmName,
          internalName: SAMPLE_VM.internalName,
          ownerEmail: SAMPLE_VM.ownerEmail ?? undefined,
          nodeName: SAMPLE_VM.nodeName ?? undefined,
          includeEnvSecrets: false
        })
        const gate = scanner.scan([
          { path: 'l3-shm.json', content: JSON.stringify({ check: l3Shm, rootCause: rc14 }) }
        ])
        expect(gate.passed).toBe(true)
        expect(gate.hitsCount).toBe(0)
      } finally {
        global.fetch = origFetch
        if (origHeliosUrl === undefined) delete process.env.HELIOS_HOST_HTTP_URL
        else process.env.HELIOS_HOST_HTTP_URL = origHeliosUrl
        fs.rmSync(tmpDir, { recursive: true, force: true })
      }
    })

    test('L4-ABR-01 + RC-17 detect 64.3 Mbps bitrate/VBV overshoot, keep 12 Mbps OK, and pass Zero-PII CanaryScanner', async () => {
      const origFetch = global.fetch
      const origInfiniUrl = process.env.INFINIGPU_HOST_HTTP_URL
      process.env.INFINIGPU_HOST_HTTP_URL = 'http://127.0.0.1:19444'

      const mockTelemetry = (bitrateMbps: number, width: number, height: number) => {
        global.fetch = (async (input: string | URL | Request) => {
          const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
          if (url.endsWith('/health')) {
            return new Response(JSON.stringify({ status: 'ok', gpus: 1 }), { status: 200, headers: { 'content-type': 'application/json' } })
          }
          if (url.endsWith('/telemetry')) {
            return new Response(JSON.stringify({
              active_sessions: [{
                vm_id: SAMPLE_VM.vmId,
                codec: 'h264',
                width,
                height,
                fps: 60,
                stream_bitrate_mbps: bitrateMbps
              }],
              encoder_stats: {
                backend: 'vaapi',
                hw_enabled: true,
                nvenc_active: false,
                vaapi_active: true,
                software_fallback: false,
                frames_encoded: 3600,
                avg_encode_us: 2100
              }
            }), { status: 200, headers: { 'content-type': 'application/json' } })
          }
          if (url.endsWith('/diag/gpu-caps')) {
            return new Response(JSON.stringify({
              version: '0.2.5',
              proto_ver: 2,
              nvenc_available: false,
              vaapi_available: true,
              encoder_backend: 'vaapi'
            }), { status: 200, headers: { 'content-type': 'application/json' } })
          }
          return new Response(JSON.stringify({}), { status: 404 })
        }) as typeof fetch
      }

      try {
        // 1. Anomalous 64.3 Mbps overshoot -> WARN + RC-17 (without falsely triggering RC-05 software fallback)
        mockTelemetry(64.3, 1920, 1080)
        const highChecks = await collectL4InfiniGpu(SAMPLE_VM, {
          includeActiveProbes: false,
          includeHeadlessProbe: false
        })
        const abrHigh = highChecks.find(c => c.id === 'L4-ABR-01')
        expect(abrHigh).toBeDefined()
        expect(abrHigh?.status).toBe('warn')
        expect(abrHigh?.severity).toBe('warning')
        expect(abrHigh?.evidence.stream_bitrate_mbps).toBe(64.3)
        expect(abrHigh?.evidence.bitrate_threshold_mbps).toBe(35)
        expect(abrHigh?.evidence.bitrate_overshoot).toBe(true)

        const corrHigh = new DiagnosticCorrelator().correlate(highChecks)
        const rc17 = corrHigh.rootCauses.find(r => r.id === 'RC-17')
        expect(rc17).toBeDefined()
        expect(rc17?.severity).toBe('warning')
        expect(rc17?.title).toContain('64.3 Mbps')
        expect(rc17?.recommendedAction).toContain('NVENC')
        expect(rc17?.recommendedAction).toContain('AMD VCN')
        expect(rc17?.recommendedAction).toContain('Intel QSV')
        expect(rc17?.evidence.stream_bitrate_mbps).toBe(64.3)
        expect(corrHigh.rootCauses.find(r => r.id === 'RC-05')).toBeUndefined()

        // Zero-PII canary verification
        const scanner = new CanaryScanner({
          vmName: SAMPLE_VM.vmName,
          internalName: SAMPLE_VM.internalName,
          ownerEmail: SAMPLE_VM.ownerEmail ?? undefined,
          nodeName: SAMPLE_VM.nodeName ?? undefined,
          includeEnvSecrets: false
        })
        const gate = scanner.scan([
          { path: 'l4-abr.json', content: JSON.stringify({ check: abrHigh, rootCause: rc17 }) }
        ])
        expect(gate.passed).toBe(true)
        expect(gate.hitsCount).toBe(0)

        // 2. Normal 12 Mbps stream at 1080p -> PASS (OK) and NO RC-17
        mockTelemetry(12.0, 1920, 1080)
        const okChecks = await collectL4InfiniGpu(SAMPLE_VM, {
          includeActiveProbes: false,
          includeHeadlessProbe: false
        })
        const abrOk = okChecks.find(c => c.id === 'L4-ABR-01')
        expect(abrOk).toBeDefined()
        expect(abrOk?.status).toBe('pass')
        expect(abrOk?.evidence.stream_bitrate_mbps).toBe(12)
        expect(abrOk?.evidence.bitrate_overshoot).toBe(false)

        const corrOk = new DiagnosticCorrelator().correlate(okChecks)
        expect(corrOk.rootCauses.find(r => r.id === 'RC-17')).toBeUndefined()
      } finally {
        global.fetch = origFetch
        if (origInfiniUrl === undefined) delete process.env.INFINIGPU_HOST_HTTP_URL
        else process.env.INFINIGPU_HOST_HTTP_URL = origInfiniUrl
      }
    })
  })
})
