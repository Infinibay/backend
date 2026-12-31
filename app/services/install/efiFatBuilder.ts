/**
 * Pure-TypeScript minimal FAT16 EFI System Partition (ESP) image builder.
 *
 * Used by unattended seed ISO builders (Windows 11/10, Ubuntu, Fedora) to pack
 * `EFI/BOOT/BOOTX64.EFI` (and optional `EFI/BOOT/grub.cfg` / `EFI/BOOT/grubx64.efi`)
 * into a UEFI-bootable El Torito `-e efiboot.img -no-emul-boot` partition image
 * with ZERO external `mtools` / `mkfs.vfat` dependencies.
 *
 * Spec: Microsoft FAT32 File System Specification (FAT16: 4085 <= clusters < 65525).
 * Default geometry: 512B/sector, 4 sectors/cluster (2 KiB clusters), >= 9 MiB image
 * (4608+ clusters -> strictly FAT16, unambiguously recognized by OVMF FatDxe).
 */

export interface EfiFatEntry {
  /** Path relative to ESP root, using forward slashes (e.g. 'EFI/BOOT/BOOTX64.EFI'). */
  path: string
  /** Raw file contents. */
  data: Buffer
}

const SECTOR_SIZE = 512
const SECTORS_PER_CLUSTER = 4 // 2048 bytes per cluster
const CLUSTER_SIZE = SECTOR_SIZE * SECTORS_PER_CLUSTER
const RESERVED_SECTORS = 1
const NUM_FATS = 2
const ROOT_ENTRY_COUNT = 512 // 512 * 32 = 16384 bytes = 32 sectors
const ROOT_DIR_SECTORS = (ROOT_ENTRY_COUNT * 32) / SECTOR_SIZE
const MIN_CLUSTERS_FAT16 = 4608 // Strictly >= 4085 so OVMF FatDxe selects FAT16

interface DirNode {
  name83: string
  subdirs: Map<string, DirNode>
  files: Array<{ name83: string; data: Buffer }>
  cluster: number
}

/**
 * Formats an uppercase FAT 8.3 directory entry name (11 ASCII bytes, space-padded).
 * Throws if a component cannot be represented cleanly in 8.3 format (UEFI boot
 * paths like `EFI/BOOT/BOOTX64.EFI`, `GRUBX64.EFI`, `GRUB.CFG` always fit 8.3).
 */
export function formatFat83Name (segment: string): string {
  const clean = segment.trim().toUpperCase()
  if (!clean || clean === '.' || clean === '..') {
    throw new Error(`Invalid FAT 8.3 path segment: "${segment}"`)
  }
  const dotIdx = clean.lastIndexOf('.')
  const base = dotIdx >= 0 ? clean.slice(0, dotIdx) : clean
  const ext = dotIdx >= 0 ? clean.slice(dotIdx + 1) : ''
  if (base.length < 1 || base.length > 8 || ext.length > 3 || /[^A-Z0-9_$-]/.test(base + ext)) {
    throw new Error(`Segment "${segment}" is not a valid FAT 8.3 filename (base<=8, ext<=3)`)
  }
  return base.padEnd(8, ' ') + ext.padEnd(3, ' ')
}

function writeDirEntry (
  buf: Buffer,
  offset: number,
  name83: string,
  attr: number,
  firstCluster: number,
  fileSize: number
): void {
  buf.write(name83, offset, 11, 'ascii')
  buf.writeUInt8(attr, offset + 11)
  buf.writeUInt8(0, offset + 12) // NTRes
  buf.writeUInt8(0, offset + 13) // CrtTimeTenth
  buf.writeUInt16LE(0, offset + 14) // CrtTime
  buf.writeUInt16LE(0x5421, offset + 16) // CrtDate (2022-01-01)
  buf.writeUInt16LE(0x5421, offset + 18) // LstAccDate
  buf.writeUInt16LE(0, offset + 20) // FstClusHI (0 for FAT16)
  buf.writeUInt16LE(0, offset + 22) // WrtTime
  buf.writeUInt16LE(0x5421, offset + 24) // WrtDate
  buf.writeUInt16LE(firstCluster & 0xFFFF, offset + 26)
  buf.writeUInt32LE(fileSize >>> 0, offset + 28)
}

/**
 * Builds a complete, OVMF-compatible FAT16 EFI System Partition image containing
 * the provided files.
 */
export function buildFat16EfiImage (entries: EfiFatEntry[], volumeLabel: string = 'INFINIBAY'): Buffer {
  if (entries.length === 0) {
    throw new Error('buildFat16EfiImage requires at least one entry')
  }

  // Build in-memory directory tree
  const root: DirNode = { name83: '           ', subdirs: new Map(), files: [], cluster: 0 }
  let dataClustersNeeded = 0

  for (const entry of entries) {
    const parts = entry.path.replace(/^\/+|\/+$/g, '').split('/').filter(Boolean)
    if (parts.length === 0) throw new Error(`Invalid empty EFI FAT entry path: "${entry.path}"`)

    let cur = root
    for (let i = 0; i < parts.length - 1; i++) {
      const dir83 = formatFat83Name(parts[i])
      let next = cur.subdirs.get(dir83)
      if (!next) {
        next = { name83: dir83, subdirs: new Map(), files: [], cluster: 0 }
        cur.subdirs.set(dir83, next)
        dataClustersNeeded += 1 // 1 cluster holds up to 64 subdirectory entries
      }
      cur = next
    }
    const file83 = formatFat83Name(parts[parts.length - 1])
    cur.files.push({ name83: file83, data: entry.data })
    if (entry.data.length > 0) {
      dataClustersNeeded += Math.ceil(entry.data.length / CLUSTER_SIZE)
    }
  }

  const totalClusters = Math.max(MIN_CLUSTERS_FAT16, dataClustersNeeded + 64)
  if (totalClusters >= 65520) {
    throw new Error(`EFI FAT16 image exceeded max cluster count (${totalClusters})`)
  }

  const sectorsPerFat = Math.ceil(((totalClusters + 2) * 2) / SECTOR_SIZE)
  const dataStartSector = RESERVED_SECTORS + NUM_FATS * sectorsPerFat + ROOT_DIR_SECTORS
  const totalSectors = dataStartSector + totalClusters * SECTORS_PER_CLUSTER
  const img = Buffer.alloc(totalSectors * SECTOR_SIZE, 0)

  // ── 1. Boot Sector / BPB (FAT16) ───────────────────────────────────────────
  img[0] = 0xEB; img[1] = 0x3C; img[2] = 0x90 // JMP short + NOP
  img.write('MSDOS5.0', 3, 8, 'ascii')
  img.writeUInt16LE(SECTOR_SIZE, 11)
  img.writeUInt8(SECTORS_PER_CLUSTER, 13)
  img.writeUInt16LE(RESERVED_SECTORS, 14)
  img.writeUInt8(NUM_FATS, 16)
  img.writeUInt16LE(ROOT_ENTRY_COUNT, 17)
  img.writeUInt16LE(totalSectors < 65536 ? totalSectors : 0, 19)
  img.writeUInt8(0xF8, 21) // Fixed/partitioned media descriptor
  img.writeUInt16LE(sectorsPerFat, 22)
  img.writeUInt16LE(32, 24) // Sectors per track
  img.writeUInt16LE(64, 26) // Heads
  img.writeUInt32LE(0, 28) // Hidden sectors
  img.writeUInt32LE(totalSectors >= 65536 ? totalSectors : 0, 32)
  img.writeUInt8(0x80, 36) // Drive number
  img.writeUInt8(0, 37) // Reserved1
  img.writeUInt8(0x29, 38) // Extended boot signature
  img.writeUInt32LE(0x494E4649, 39) // Volume ID ('INFI')
  const safeLabel = volumeLabel.toUpperCase().replace(/[^A-Z0-9_ -]/g, '').slice(0, 11).padEnd(11, ' ')
  img.write(safeLabel, 43, 11, 'ascii')
  img.write('FAT16   ', 54, 8, 'ascii')
  img.writeUInt16LE(0xAA55, 510)

  // ── 2. FAT table helpers ──────────────────────────────────────────────────
  const fat1Offset = RESERVED_SECTORS * SECTOR_SIZE
  const fat2Offset = fat1Offset + sectorsPerFat * SECTOR_SIZE
  const setFat = (cluster: number, value: number): void => {
    img.writeUInt16LE(value & 0xFFFF, fat1Offset + cluster * 2)
    img.writeUInt16LE(value & 0xFFFF, fat2Offset + cluster * 2)
  }
  setFat(0, 0xFFF8) // Media descriptor
  setFat(1, 0xFFFF) // EOC marker

  let nextCluster = 2
  const clusterToOffset = (cluster: number): number =>
    (dataStartSector + (cluster - 2) * SECTORS_PER_CLUSTER) * SECTOR_SIZE

  const allocChain = (data: Buffer): number => {
    if (data.length === 0) return 0
    const count = Math.ceil(data.length / CLUSTER_SIZE)
    const start = nextCluster
    for (let i = 0; i < count; i++) {
      const c = nextCluster++
      const slice = data.subarray(i * CLUSTER_SIZE, (i + 1) * CLUSTER_SIZE)
      slice.copy(img, clusterToOffset(c))
      setFat(c, i + 1 < count ? nextCluster : 0xFFFF)
    }
    return start
  }

  // Assign clusters to subdirectories first
  const assignDirClusters = (node: DirNode): void => {
    for (const sub of node.subdirs.values()) {
      sub.cluster = nextCluster++
      setFat(sub.cluster, 0xFFFF)
      assignDirClusters(sub)
    }
  }
  assignDirClusters(root)

  // Populate directory tables (root + subdirectories)
  const populateDir = (node: DirNode, parentCluster: number): void => {
    let dirOffset: number
    let maxEntries: number
    let entryIdx = 0

    if (node === root) {
      dirOffset = (RESERVED_SECTORS + NUM_FATS * sectorsPerFat) * SECTOR_SIZE
      maxEntries = ROOT_ENTRY_COUNT
      // Volume label entry at index 0
      writeDirEntry(img, dirOffset, safeLabel, 0x08, 0, 0)
      entryIdx = 1
    } else {
      dirOffset = clusterToOffset(node.cluster)
      maxEntries = CLUSTER_SIZE / 32
      // '.' and '..' mandatory directory entries
      writeDirEntry(img, dirOffset + 0 * 32, '.          ', 0x10, node.cluster, 0)
      writeDirEntry(img, dirOffset + 1 * 32, '..         ', 0x10, parentCluster, 0)
      entryIdx = 2
    }

    for (const sub of node.subdirs.values()) {
      if (entryIdx >= maxEntries) throw new Error(`FAT16 directory overflow in ${node.name83}`)
      writeDirEntry(img, dirOffset + entryIdx * 32, sub.name83, 0x10, sub.cluster, 0)
      entryIdx++
      populateDir(sub, node.cluster)
    }

    for (const file of node.files) {
      if (entryIdx >= maxEntries) throw new Error(`FAT16 directory overflow in ${node.name83}`)
      const firstCluster = allocChain(file.data)
      writeDirEntry(img, dirOffset + entryIdx * 32, file.name83, 0x20, firstCluster, file.data.length)
      entryIdx++
    }
  }

  populateDir(root, 0)
  return img
}
