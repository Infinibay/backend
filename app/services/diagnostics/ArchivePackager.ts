import * as zlib from 'zlib'

export const MAX_ARCHIVE_UNCOMPRESSED_BYTES = 16 * 1024 * 1024 // 16 MiB strict cap

export interface TarInputFile {
  path: string
  content: string | Buffer
  mode?: number
}

export interface ParsedTarEntry {
  name: string
  size: number
  mode: number
  uid: number
  gid: number
  mtime: number
  typeflag: string
  uname: string
  gname: string
  checksumValid: boolean
  content: Buffer
}

function validateTarPath (rawPath: string): string {
  const normalized = rawPath.replace(/\\/g, '/').replace(/^\/+/, '')
  if (!normalized || normalized.includes('\x00')) {
    throw new Error(`Invalid tar entry path: empty or contains NUL`)
  }
  const segments = normalized.split('/')
  if (segments.some(seg => seg === '' || seg === '.' || seg === '..')) {
    throw new Error(`Unsafe tar entry path rejected: ${rawPath}`)
  }
  if (Buffer.byteLength(normalized, 'utf8') > 100) {
    throw new Error(`Tar entry path exceeds 100-byte ustar name limit: ${normalized}`)
  }
  return normalized
}

function writeOctal (buf: Buffer, offset: number, width: number, value: number): void {
  const str = value.toString(8).padStart(width - 1, '0')
  buf.write(str.slice(-(width - 1)), offset, width - 1, 'ascii')
  buf[offset + width - 1] = 0
}

function computeHeaderChecksum (header: Buffer): number {
  let sum = 0
  for (let i = 0; i < 512; i++) {
    // Checksum field (bytes 148..155) is treated as ASCII spaces (0x20)
    sum += i >= 148 && i < 156 ? 0x20 : header[i]
  }
  return sum
}

function buildUstarHeader (name: string, size: number, mode = 0o644): Buffer {
  const header = Buffer.alloc(512, 0)

  // name (0..99)
  header.write(name, 0, Math.min(100, Buffer.byteLength(name, 'utf8')), 'utf8')
  // mode (100..107)
  writeOctal(header, 100, 8, mode)
  // uid (108..115) = 0
  writeOctal(header, 108, 8, 0)
  // gid (116..123) = 0
  writeOctal(header, 116, 8, 0)
  // size (124..135)
  writeOctal(header, 124, 12, size)
  // mtime (136..147) = 0 (deterministic)
  writeOctal(header, 136, 12, 0)
  // chksum placeholder (148..155) = spaces
  header.fill(0x20, 148, 156)
  // typeflag (156) = '0' (regular file)
  header[156] = 0x30
  // magic (257..262) = "ustar\0"
  header.write('ustar\0', 257, 6, 'ascii')
  // version (263..264) = "00"
  header.write('00', 263, 2, 'ascii')
  // uname (265..296) = "root"
  header.write('root', 265, 4, 'ascii')
  // gname (297..328) = "root"
  header.write('root', 297, 4, 'ascii')
  // devmajor (329..336) = 0
  writeOctal(header, 329, 8, 0)
  // devminor (337..344) = 0
  writeOctal(header, 337, 8, 0)

  // Finalize 512-byte header checksum: 6 octal digits + NUL + space
  const chksum = computeHeaderChecksum(header)
  const chksumStr = chksum.toString(8).padStart(6, '0')
  header.write(chksumStr, 148, 6, 'ascii')
  header[154] = 0
  header[155] = 0x20

  return header
}

/**
 * Pure in-RAM POSIX ustar `.tar.gz` packager.
 *
 * - Zero temporary files on disk
 * - Deterministic `mtime=0`, `uid=0`, `gid=0`, `uname="root"`, `gname="root"`
 * - Deterministic gzip header (`MTIME=0`, `FNAME` absent)
 * - Strict 16 MiB total uncompressed size cap
 */
export function buildTarGzArchive (
  files: TarInputFile[],
  options?: { rootPrefix?: string; maxUncompressedBytes?: number }
): Buffer {
  const maxBytes = options?.maxUncompressedBytes ?? MAX_ARCHIVE_UNCOMPRESSED_BYTES
  const prefix = options?.rootPrefix ? validateTarPath(options.rootPrefix) : ''

  const chunks: Buffer[] = []
  let totalUncompressed = 0

  for (const file of files) {
    const cleanRel = validateTarPath(file.path)
    const entryPath = prefix ? validateTarPath(`${prefix}/${cleanRel}`) : cleanRel
    const data = Buffer.isBuffer(file.content) ? file.content : Buffer.from(file.content, 'utf8')

    totalUncompressed += data.length
    if (totalUncompressed > maxBytes) {
      throw new Error(
        `Diagnostic archive exceeds strict uncompressed size cap (${totalUncompressed} > ${maxBytes} bytes)`
      )
    }

    const header = buildUstarHeader(entryPath, data.length, file.mode ?? 0o644)
    chunks.push(header)
    if (data.length > 0) {
      chunks.push(data)
      const rem = data.length % 512
      if (rem !== 0) {
        chunks.push(Buffer.alloc(512 - rem, 0))
      }
    }
  }

  // POSIX tar end-of-archive marker: two 512-byte zero blocks
  chunks.push(Buffer.alloc(1024, 0))

  const tarBuffer = Buffer.concat(chunks)
  const gzBuffer = zlib.gzipSync(tarBuffer, { level: 6 })

  // Zero out gzip MTIME (bytes 4..7) and ensure OS byte = 3 (Unix) for deterministic output
  if (gzBuffer.length >= 10) {
    gzBuffer[4] = 0
    gzBuffer[5] = 0
    gzBuffer[6] = 0
    gzBuffer[7] = 0
    gzBuffer[9] = 3
  }

  return gzBuffer
}

function readCString (buf: Buffer, start: number, len: number): string {
  const slice = buf.subarray(start, start + len)
  const nul = slice.indexOf(0)
  return (nul === -1 ? slice : slice.subarray(0, nul)).toString('utf8')
}

function readOctal (buf: Buffer, start: number, len: number): number {
  const raw = readCString(buf, start, len).trim()
  if (!raw) return 0
  return Number.parseInt(raw, 8)
}

/**
 * Parses an in-RAM `.tar.gz` buffer and returns all ustar entries with header metadata
 * and checksum verification status (used for integrity checks & unit tests).
 */
export function listTarGzEntries (gzBuf: Buffer): ParsedTarEntry[] {
  const tarBuf = zlib.gunzipSync(gzBuf)
  const entries: ParsedTarEntry[] = []
  let offset = 0

  while (offset + 512 <= tarBuf.length) {
    const header = tarBuf.subarray(offset, offset + 512)
    // End-of-archive: all-zero block
    let allZero = true
    for (let i = 0; i < 512; i++) {
      if (header[i] !== 0) {
        allZero = false
        break
      }
    }
    if (allZero) break

    const prefix = readCString(header, 345, 155)
    const rawName = readCString(header, 0, 100)
    const name = prefix ? `${prefix}/${rawName}` : rawName
    const mode = readOctal(header, 100, 8)
    const uid = readOctal(header, 108, 8)
    const gid = readOctal(header, 116, 8)
    const size = readOctal(header, 124, 12)
    const mtime = readOctal(header, 136, 12)
    const storedChecksum = readOctal(header, 148, 8)
    const computedChecksum = computeHeaderChecksum(header)
    const typeflag = String.fromCharCode(header[156] || 0x30)
    const uname = readCString(header, 265, 32)
    const gname = readCString(header, 297, 32)

    offset += 512
    if (offset + size > tarBuf.length) {
      throw new Error(`Truncated tar entry payload for ${name}`)
    }

    const content = Buffer.from(tarBuf.subarray(offset, offset + size))
    const paddedSize = Math.ceil(size / 512) * 512
    offset += paddedSize

    entries.push({
      name,
      size,
      mode,
      uid,
      gid,
      mtime,
      typeflag,
      uname,
      gname,
      checksumValid: storedChecksum === computedChecksum,
      content
    })
  }

  return entries
}
