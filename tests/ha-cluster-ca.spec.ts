import 'reflect-metadata'
import fs from 'fs'
import os from 'os'
import path from 'path'
import forge from 'node-forge'
import { describe, it, expect, beforeEach, afterEach } from '@jest/globals'
import {
  ClusterCA,
  DEFAULT_VIRTUAL_CONTROL_PLANE_CN,
  resolveControlPlaneCn
} from '../app/services/node/ClusterCA'
import { masterIdentity, resetMasterIdentityCacheForTests } from '../app/services/node/NodeDispatcher'

describe('ClusterCA HA Virtual CN & VIP SANs', () => {
  let tmpDir: string
  const savedEnv: Record<string, string | undefined> = {}

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'infinibay-ha-ca-'))
    for (const key of ['INFINIBAY_CLUSTER_MODE', 'INFINIBAY_CONTROL_PLANE_CN', 'INFINIBAY_VIP', 'INFINIBAY_NODE_NAME', 'INFINIBAY_CONTROL_PLANE_SANS', 'INFINIBAY_CLUSTER_CA_DIR']) {
      savedEnv[key] = process.env[key]
      delete process.env[key]
    }
    resetMasterIdentityCacheForTests()
  })

  afterEach(() => {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  it('resolves virtual CN in HA mode, honors explicit INFINIBAY_CONTROL_PLANE_CN, and preserves node name in single mode', () => {
    process.env.INFINIBAY_NODE_NAME = 'master-1'
    expect(resolveControlPlaneCn()).toBe('master-1')

    process.env.INFINIBAY_CLUSTER_MODE = 'ha'
    expect(resolveControlPlaneCn()).toBe(DEFAULT_VIRTUAL_CONTROL_PLANE_CN)

    process.env.INFINIBAY_CONTROL_PLANE_CN = 'custom-cp.internal'
    expect(resolveControlPlaneCn()).toBe('custom-cp.internal')
  })

  it('mints master leaf with virtual CN + VIP IP SAN + extra SANs and strict 0600 key permissions', () => {
    process.env.INFINIBAY_CLUSTER_MODE = 'ha'
    process.env.INFINIBAY_VIP = '10.0.10.50'

    const ca = new ClusterCA(tmpDir)
    const identity = ca.getMasterIdentity(undefined, { extraSans: ['cp.infinibay.local'] })

    const cert = forge.pki.certificateFromPem(identity.cert)
    expect(cert.subject.getField('CN')?.value).toBe('infinibay-control-plane')

    const sanExt = cert.getExtension('subjectAltName') as { altNames: Array<{ type: number, value?: string, ip?: string }> }
    expect(sanExt).toBeTruthy()
    expect(sanExt.altNames.some(a => a.type === 7 && (a.ip === '10.0.10.50' || a.value === '10.0.10.50'))).toBe(true)
    expect(sanExt.altNames.some(a => a.type === 2 && a.value === 'infinibay-control-plane')).toBe(true)
    expect(sanExt.altNames.some(a => a.type === 2 && a.value === 'cp.infinibay.local')).toBe(true)

    // Verify strict 0600 permissions on both CA private key and master leaf private key
    const caKeyMode = fs.statSync(path.join(tmpDir, 'cluster-ca-key.pem')).mode & 0o777
    const masterKeyMode = fs.statSync(path.join(tmpDir, 'cluster-master-key.pem')).mode & 0o777
    expect(caKeyMode).toBe(0o600)
    expect(masterKeyMode).toBe(0o600)
  })

  it('reuses persisted identity on standby node from shared CA dir, and re-mints when VIP changes', () => {
    process.env.INFINIBAY_CLUSTER_MODE = 'ha'
    process.env.INFINIBAY_VIP = '10.0.10.50'

    const primaryCa = new ClusterCA(tmpDir)
    const id1 = primaryCa.getMasterIdentity()

    // Standby node reading the same shared CA directory gets the exact same identity
    const standbyCa = new ClusterCA(tmpDir)
    const id2 = standbyCa.getMasterIdentity()
    expect(id2.cert).toBe(id1.cert)
    expect(id2.ca).toBe(id1.ca)

    // Changing VIP triggers automatic re-mint with the new IP SAN
    process.env.INFINIBAY_VIP = '10.0.10.99'
    const id3 = standbyCa.getMasterIdentity()
    expect(id3.cert).not.toBe(id1.cert)
    const cert3 = forge.pki.certificateFromPem(id3.cert)
    const sanExt3 = cert3.getExtension('subjectAltName') as { altNames: Array<{ type: number, value?: string, ip?: string }> }
    expect(sanExt3.altNames.some(a => a.type === 7 && (a.ip === '10.0.10.99' || a.value === '10.0.10.99'))).toBe(true)
  })

  it('NodeDispatcher.masterIdentity() preserves the HA virtual CN and never overwrites shared master cert with physical hostname', () => {
    process.env.INFINIBAY_CLUSTER_MODE = 'ha'
    process.env.INFINIBAY_NODE_NAME = 'physical-cp-node-1'
    process.env.INFINIBAY_VIP = '10.0.10.50'
    process.env.INFINIBAY_CLUSTER_CA_DIR = tmpDir

    const ca = new ClusterCA(tmpDir)
    const serverIdentity = ca.getMasterIdentity(resolveControlPlaneCn())
    const beforeCertPem = fs.readFileSync(path.join(tmpDir, 'cluster-master-cert.pem'), 'utf8')

    // Calling NodeDispatcher.masterIdentity() must reuse the virtual CN cert, NOT overwrite it with physical-cp-node-1
    const dispatcherIdentity = masterIdentity()
    const afterCertPem = fs.readFileSync(path.join(tmpDir, 'cluster-master-cert.pem'), 'utf8')

    expect(dispatcherIdentity.cert).toBe(serverIdentity.cert)
    expect(afterCertPem).toBe(beforeCertPem)

    const parsed = forge.pki.certificateFromPem(dispatcherIdentity.cert)
    expect(parsed.subject.getField('CN')?.value).toBe('infinibay-control-plane')
  })
})
