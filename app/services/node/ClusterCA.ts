import fs from 'fs'
import os from 'os'
import net from 'net'
import path from 'path'
import crypto from 'crypto'
import forge from 'node-forge'
import logger from '@main/logger'
import { certFingerprint, certExpiresWithinDays, csrPublicKeyFingerprint } from './clusterCrypto'
import type { ClusterIdentity } from './clusterMtls'

/**
 * Multi-node Phase 2 (onboarding) + HA Control Plane Virtual Identity (Spec 01 §4.1A):
 * the cluster's private Certificate Authority.
 *
 * In HA mode (`INFINIBAY_CLUSTER_MODE=ha`) or when `INFINIBAY_CONTROL_PLANE_CN` is set,
 * the control-plane leaf certificate uses a virtual cluster CN (default
 * `infinibay-control-plane`) and includes Subject Alternative Names (SANs) for the
 * floating VIP (`INFINIBAY_VIP`) and any configured extra SANs. This lets standby
 * control-plane nodes serve a valid mTLS certificate on VIP takeover without
 * re-enrolling compute agents.
 *
 * All key/cert writes use atomic temp-file + chmod + rename so `caDir` can safely
 * reside on a shared NFSv4 mount with strict `0600` private key permissions.
 */

export interface IssuedCert {
  /** PEM of the signed client certificate. */
  certPem: string
  /** SHA-256 fingerprint of the certificate (lowercase hex, no separators). */
  fingerprint: string
  /** notAfter as an ISO string (for storage / renewal scheduling). */
  notAfter: string
}

export interface MasterIdentityOptions {
  /** Floating VIP IP or FQDN to embed as a SAN (defaults to process.env.INFINIBAY_VIP). */
  vip?: string
  /** Additional DNS/IP SANs to embed (defaults to process.env.INFINIBAY_CONTROL_PLANE_SANS). */
  extraSans?: string[]
}

interface ForgeAltName {
  type: 2 | 7
  value?: string
  ip?: string
}

const CA_KEY_FILE = 'cluster-ca-key.pem'
const CA_CERT_FILE = 'cluster-ca-cert.pem'
// The master's own leaf identity (used as BOTH the cluster mTLS server cert and
// the client cert for master→agent calls — node leaves carry serverAuth+clientAuth
// too, so a single leaf serves both roles).
const MASTER_KEY_FILE = 'cluster-master-key.pem'
const MASTER_CERT_FILE = 'cluster-master-cert.pem'

export const DEFAULT_VIRTUAL_CONTROL_PLANE_CN = 'infinibay-control-plane'

// Validity windows. The CA is long-lived (cluster lifetime); node + master leaves
// are shorter-lived and re-minted as they approach expiry.
const CA_VALIDITY_YEARS = 10
const NODE_CERT_VALIDITY_DAYS = 365
// Re-mint the master's own leaf this many days before it expires, so a
// long-running cluster never hits a fixed-date outage on the OPS channel.
const MASTER_CERT_RENEW_BEFORE_DAYS = 30

/**
 * Resolve the Common Name for the control plane's mTLS server/client leaf certificate.
 * - Explicit `INFINIBAY_CONTROL_PLANE_CN` always wins.
 * - In HA mode (`INFINIBAY_CLUSTER_MODE=ha`), defaults to `infinibay-control-plane`
 *   so any standby node taking over the VIP presents the exact same CN.
 * - In single-node mode, preserves backwards compatibility with `INFINIBAY_NODE_NAME || os.hostname()`.
 */
export function resolveControlPlaneCn (overrideCn?: string): string {
  const explicit = overrideCn?.trim()
  if (explicit) return explicit
  const envCn = process.env.INFINIBAY_CONTROL_PLANE_CN?.trim()
  if (envCn) return envCn
  if ((process.env.INFINIBAY_CLUSTER_MODE ?? '').toLowerCase() === 'ha') {
    return DEFAULT_VIRTUAL_CONTROL_PLANE_CN
  }
  return process.env.INFINIBAY_NODE_NAME || os.hostname()
}

function parseCsvSans (raw?: string): string[] {
  if (!raw) return []
  return raw.split(',').map(s => s.trim()).filter(Boolean)
}

function buildAltNames (commonName: string, vip?: string, extraSans: string[] = []): ForgeAltName[] {
  const entries = [commonName, ...(vip ? [vip] : []), ...extraSans]
    .map(v => v.trim())
    .filter(Boolean)

  const seen = new Set<string>()
  const result: ForgeAltName[] = []

  for (const entry of entries) {
    const isIp = net.isIP(entry) !== 0
    const dedupeKey = `${isIp ? 'ip' : 'dns'}:${entry.toLowerCase()}`
    if (seen.has(dedupeKey)) continue
    seen.add(dedupeKey)
    if (isIp) {
      result.push({ type: 7, ip: entry })
    } else {
      result.push({ type: 2, value: entry })
    }
  }
  return result
}

function certMatchesIdentity (certPem: string, keyPem: string, expectedCn: string, expectedAltNames: ForgeAltName[]): boolean {
  try {
    // Ensure key and cert actually match (guards against torn writes on shared mounts).
    if (!new crypto.X509Certificate(certPem).checkPrivateKey(crypto.createPrivateKey(keyPem))) {
      return false
    }
    const cert = forge.pki.certificateFromPem(certPem)
    const cnAttr = cert.subject.getField('CN')
    if (!cnAttr || cnAttr.value !== expectedCn) {
      return false
    }
    if (expectedAltNames.length === 0) {
      return true
    }
    const sanExt = cert.getExtension('subjectAltName') as { altNames?: Array<{ type: number, value?: string, ip?: string }> } | null
    const actual = sanExt?.altNames ?? []
    for (const wanted of expectedAltNames) {
      const found = actual.some(a => {
        if (wanted.type === 7) return a.type === 7 && (a.ip === wanted.ip || a.value === wanted.ip)
        return a.type === 2 && (a.value ?? '').toLowerCase() === (wanted.value ?? '').toLowerCase()
      })
      if (!found) return false
    }
    return true
  } catch {
    return false
  }
}

/**
 * Atomic file write with explicit permission enforcement (`0600` for private keys,
 * `0644` for public certs). Safe on shared NFSv4 mounts because readers see either
 * the previous complete file or the new complete file, never a half-written PEM.
 */
function writeFileAtomic (targetPath: string, content: string, mode: number): void {
  const dir = path.dirname(targetPath)
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const tmpName = `.${path.basename(targetPath)}.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`
  const tmpPath = path.join(dir, tmpName)
  try {
    fs.writeFileSync(tmpPath, content, { mode })
    fs.chmodSync(tmpPath, mode)
    fs.renameSync(tmpPath, targetPath)
  } catch (err) {
    try { fs.unlinkSync(tmpPath) } catch { /* ignore */ }
    throw err
  }
}

export class ClusterCA {
  private readonly caDir: string
  private caCert?: forge.pki.Certificate
  private caKey?: forge.pki.rsa.PrivateKey

  constructor (caDir?: string) {
    this.caDir = caDir ?? process.env.INFINIBAY_CLUSTER_CA_DIR ?? '/opt/infinibay/ca'
  }

  private keyPath (): string { return path.join(this.caDir, CA_KEY_FILE) }
  private certPath (): string { return path.join(this.caDir, CA_CERT_FILE) }

  /**
   * Load the CA from disk, or generate + persist it on first use. Idempotent:
   * once loaded it is cached in-process. The private key file is written atomically
   * with mode `0600` so shared-mount HA deployments remain race-free and secure.
   */
  loadOrCreate (): void {
    if (this.caCert && this.caKey) return

    if (fs.existsSync(this.keyPath()) && fs.existsSync(this.certPath())) {
      this.caKey = forge.pki.privateKeyFromPem(fs.readFileSync(this.keyPath(), 'utf8')) as forge.pki.rsa.PrivateKey
      this.caCert = forge.pki.certificateFromPem(fs.readFileSync(this.certPath(), 'utf8'))
      return
    }

    logger.info('🔐 Generating cluster CA (first run)...')
    const keys = forge.pki.rsa.generateKeyPair(2048)
    const cert = forge.pki.createCertificate()
    cert.publicKey = keys.publicKey
    // Random positive serial (leading 0 byte avoids a negative two's-complement).
    cert.serialNumber = '00' + forge.util.bytesToHex(forge.random.getBytesSync(16))
    cert.validity.notBefore = new Date()
    cert.validity.notAfter = new Date()
    cert.validity.notAfter.setFullYear(cert.validity.notBefore.getFullYear() + CA_VALIDITY_YEARS)

    const attrs = [{ name: 'commonName', value: 'Infinibay Cluster CA' }, { name: 'organizationName', value: 'Infinibay' }]
    cert.setSubject(attrs)
    cert.setIssuer(attrs) // self-signed
    cert.setExtensions([
      { name: 'basicConstraints', cA: true, critical: true },
      { name: 'keyUsage', keyCertSign: true, cRLSign: true, critical: true }
    ])
    cert.sign(keys.privateKey, forge.md.sha256.create())

    fs.mkdirSync(this.caDir, { recursive: true, mode: 0o700 })
    // Re-check immediately before atomic commit in case a peer control-plane node
    // on the same shared mount finished initializing the CA while we generated RSA keys.
    if (fs.existsSync(this.keyPath()) && fs.existsSync(this.certPath())) {
      this.caKey = forge.pki.privateKeyFromPem(fs.readFileSync(this.keyPath(), 'utf8')) as forge.pki.rsa.PrivateKey
      this.caCert = forge.pki.certificateFromPem(fs.readFileSync(this.certPath(), 'utf8'))
      return
    }

    writeFileAtomic(this.keyPath(), forge.pki.privateKeyToPem(keys.privateKey), 0o600)
    writeFileAtomic(this.certPath(), forge.pki.certificateToPem(cert), 0o644)

    this.caKey = keys.privateKey
    this.caCert = cert
    logger.info(`🔐 Cluster CA created at ${this.caDir} (fingerprint ${this.caFingerprint()})`)
  }

  /** PEM of the CA certificate (nodes pin this). */
  getCaCertPem (): string {
    this.loadOrCreate()
    return forge.pki.certificateToPem(this.caCert!)
  }

  /** SHA-256 fingerprint of the CA cert — the value pinned out-of-band / in the SAS. */
  caFingerprint (): string {
    this.loadOrCreate()
    return ClusterCA.fingerprintOf(this.caCert!)
  }

  /**
   * Sign a node's CSR into a client certificate. The issued identity (CN) is the
   * master-decided `nodeName`, NOT whatever the CSR self-asserts — enrollment, not
   * the applicant, decides identity. Only the CSR's public key is trusted (after
   * verifying the CSR self-signature).
   */
  signNodeCsr (csrPem: string, nodeName: string): IssuedCert {
    this.loadOrCreate()
    const csr = forge.pki.certificationRequestFromPem(csrPem)
    if (!csr.verify()) {
      throw new Error('CSR self-signature is invalid')
    }
    if (!csr.publicKey) {
      throw new Error('CSR has no public key')
    }
    // Identity is assigned by the master, not copied from the CSR subject; only
    // the CSR's public key is trusted (after the self-signature check above).
    const cert = this.signLeaf(csr.publicKey, nodeName)
    return {
      certPem: forge.pki.certificateToPem(cert),
      fingerprint: ClusterCA.fingerprintOf(cert),
      notAfter: cert.validity.notAfter.toISOString()
    }
  }

  /**
   * The control plane's own mTLS identity (key + leaf cert + CA), load-or-created
   * under the CA dir. Used as the cluster mTLS server certificate AND as the client
   * certificate for master→agent verb calls (the leaf carries serverAuth +
   * clientAuth).
   *
   * In HA mode, pass `resolveControlPlaneCn()` (e.g. `infinibay-control-plane`) and
   * `INFINIBAY_VIP` so the leaf includes the virtual CN and VIP IP SAN. If the
   * persisted leaf's CN or SANs no longer match (e.g. after upgrading to HA or
   * changing the VIP), it is automatically re-minted atomically.
   */
  getMasterIdentity (masterName?: string, opts: MasterIdentityOptions = {}): ClusterIdentity {
    this.loadOrCreate()
    const cn = resolveControlPlaneCn(masterName)
    const vip = (opts.vip ?? process.env.INFINIBAY_VIP ?? '').trim() || undefined
    const extraSans = opts.extraSans ?? parseCsvSans(process.env.INFINIBAY_CONTROL_PLANE_SANS)
    const altNames = buildAltNames(cn, vip, extraSans)

    const keyPath = path.join(this.caDir, MASTER_KEY_FILE)
    const certPath = path.join(this.caDir, MASTER_CERT_FILE)
    const ca = this.getCaCertPem()

    // Reuse the persisted leaf UNLESS it is missing, near expiry, mismatched key/cert,
    // or missing the required CN / VIP SANs.
    if (fs.existsSync(keyPath) && fs.existsSync(certPath)) {
      const keyPem = fs.readFileSync(keyPath, 'utf8')
      const certPem = fs.readFileSync(certPath, 'utf8')
      const notExpiring = !ClusterCA.expiresWithinDays(certPem, MASTER_CERT_RENEW_BEFORE_DAYS)
      if (notExpiring && certMatchesIdentity(certPem, keyPem, cn, altNames)) {
        return { key: keyPem, cert: certPem, ca }
      }
      logger.info(`🔐 Cluster master identity requires re-mint (CN=${cn}${vip ? `, VIP=${vip}` : ''})`)
    }

    const keys = forge.pki.rsa.generateKeyPair(2048)
    const cert = this.signLeaf(keys.publicKey, cn, altNames)
    const keyPem = forge.pki.privateKeyToPem(keys.privateKey)
    const certPem = forge.pki.certificateToPem(cert)

    writeFileAtomic(keyPath, keyPem, 0o600)
    writeFileAtomic(certPath, certPem, 0o644)

    const sanSummary = altNames.map(a => a.ip ?? a.value).join(', ')
    logger.info(`🔐 Cluster master identity minted (CN=${cn}, SANs=[${sanSummary}], valid ${NODE_CERT_VALIDITY_DAYS}d)`)
    return { key: keyPem, cert: certPem, ca }
  }

  /** True if the PEM cert is expired or expires within `days` from now. */
  static expiresWithinDays (certPem: string, days: number): boolean {
    return certExpiresWithinDays(certPem, days)
  }

  /**
   * Mint a CA-signed leaf certificate (cA:false, digitalSignature/keyEncipherment,
   * extKeyUsage clientAuth+serverAuth) for `commonName`, valid NODE_CERT_VALIDITY_DAYS.
   * Optionally embeds Subject Alternative Names (DNS / IP SANs, e.g. cluster VIP).
   */
  private signLeaf (
    publicKey: forge.pki.PublicKey,
    commonName: string,
    altNames?: ForgeAltName[]
  ): forge.pki.Certificate {
    const cert = forge.pki.createCertificate()
    cert.publicKey = publicKey
    cert.serialNumber = '00' + forge.util.bytesToHex(forge.random.getBytesSync(16))
    cert.validity.notBefore = new Date()
    cert.validity.notAfter = new Date()
    cert.validity.notAfter.setDate(cert.validity.notBefore.getDate() + NODE_CERT_VALIDITY_DAYS)
    cert.setSubject([{ name: 'commonName', value: commonName }])
    cert.setIssuer(this.caCert!.subject.attributes)

    const extensions: Array<Record<string, unknown>> = [
      { name: 'basicConstraints', cA: false, critical: true },
      { name: 'keyUsage', digitalSignature: true, keyEncipherment: true, critical: true },
      { name: 'extKeyUsage', clientAuth: true, serverAuth: true }
    ]
    if (altNames && altNames.length > 0) {
      extensions.push({ name: 'subjectAltName', altNames })
    }
    cert.setExtensions(extensions)
    cert.sign(this.caKey!, forge.md.sha256.create())
    return cert
  }

  /** SHA-256 fingerprint (lowercase hex) of a PEM certificate. */
  static fingerprint (certPem: string): string {
    return certFingerprint(certPem)
  }

  /**
   * SHA-256 fingerprint of the PUBLIC KEY inside a CSR. Binds a pending enrollment
   * to a specific keypair (the node must re-present the SAME public key at poll
   * time) and is mixed into the SAS code. Delegates to the shared cluster crypto.
   */
  static csrPublicKeyFingerprint (csrPem: string): string {
    return csrPublicKeyFingerprint(csrPem)
  }

  private static fingerprintOf (cert: forge.pki.Certificate): string {
    return certFingerprint(forge.pki.certificateToPem(cert))
  }
}
