import { createWriteStream } from 'node:fs'
import { mkdir, open } from 'node:fs/promises'
import type { FileHandle } from 'node:fs/promises'
import { dirname, join, normalize, sep } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { Readable } from 'node:stream'
import { createInflateRaw } from 'node:zlib'

/**
 * A dependency-free zip reader, sized for Meta's "Download your information"
 * archives: it reads the central directory with ranged reads and streams each
 * entry to disk, so a 20 GB export never lands in memory. Handles store (0) and
 * deflate (8), plus Zip64 for exports past the 4 GB / 65 535-entry ceilings.
 */

const SIG_EOCD = 0x06054b50
const SIG_EOCD64 = 0x06064b50
const SIG_EOCD64_LOCATOR = 0x07064b50
const SIG_CENTRAL = 0x02014b50
const SIG_LOCAL = 0x04034b50

export interface ZipEntry {
  /** Path inside the archive, forward-slash separated. */
  name: string
  method: number
  compressedSize: number
  uncompressedSize: number
  localHeaderOffset: number
  isDirectory: boolean
}

async function readAt(
  handle: FileHandle,
  offset: number,
  length: number,
): Promise<Buffer> {
  const buffer = Buffer.alloc(length)
  let read = 0
  while (read < length) {
    const { bytesRead } = await handle.read(
      buffer,
      read,
      length - read,
      offset + read,
    )
    if (bytesRead === 0) break
    read += bytesRead
  }
  return read === length ? buffer : buffer.subarray(0, read)
}

interface CentralDirectoryLocation {
  offset: number
  size: number
  entries: number
}

async function findCentralDirectory(
  handle: FileHandle,
  fileSize: number,
): Promise<CentralDirectoryLocation> {
  // The EOCD sits at the very end, possibly behind a <=64 KB archive comment.
  const tailLength = Math.min(fileSize, 66 * 1024)
  const tail = await readAt(handle, fileSize - tailLength, tailLength)

  let eocd = -1
  for (let i = tail.length - 22; i >= 0; i--) {
    if (tail.readUInt32LE(i) === SIG_EOCD) {
      eocd = i
      break
    }
  }
  if (eocd < 0)
    throw new Error('not a zip file: end-of-central-directory not found')

  let entries = tail.readUInt16LE(eocd + 10)
  let size = tail.readUInt32LE(eocd + 12)
  let offset = tail.readUInt32LE(eocd + 16)

  // Any of those three saturated means the real values live in the Zip64 record.
  const saturated =
    entries === 0xffff || size === 0xffffffff || offset === 0xffffffff
  if (saturated) {
    const locator = eocd - 20
    if (locator >= 0 && tail.readUInt32LE(locator) === SIG_EOCD64_LOCATOR) {
      const eocd64Offset = Number(tail.readBigUInt64LE(locator + 8))
      const record = await readAt(handle, eocd64Offset, 56)
      if (record.length >= 56 && record.readUInt32LE(0) === SIG_EOCD64) {
        entries = Number(record.readBigUInt64LE(32))
        size = Number(record.readBigUInt64LE(40))
        offset = Number(record.readBigUInt64LE(48))
      }
    }
  }

  return { offset, size, entries }
}

/** Read every entry's metadata without decompressing anything. */
export async function listZipEntries(
  zipPath: string,
): Promise<Array<ZipEntry>> {
  const handle = await open(zipPath, 'r')
  try {
    const { size: fileSize } = await handle.stat()
    const cd = await findCentralDirectory(handle, fileSize)
    const buffer = await readAt(handle, cd.offset, cd.size)

    const entries: Array<ZipEntry> = []
    let pos = 0
    while (pos + 46 <= buffer.length) {
      if (buffer.readUInt32LE(pos) !== SIG_CENTRAL) break
      const flags = buffer.readUInt16LE(pos + 8)
      const method = buffer.readUInt16LE(pos + 10)
      let compressedSize = buffer.readUInt32LE(pos + 20)
      let uncompressedSize = buffer.readUInt32LE(pos + 24)
      const nameLength = buffer.readUInt16LE(pos + 28)
      const extraLength = buffer.readUInt16LE(pos + 30)
      const commentLength = buffer.readUInt16LE(pos + 32)
      let localHeaderOffset = buffer.readUInt32LE(pos + 42)

      const nameStart = pos + 46
      const nameBytes = buffer.subarray(nameStart, nameStart + nameLength)
      // Bit 11 promises UTF-8; in practice Meta writes ASCII either way.
      const name = nameBytes.toString(flags & 0x800 ? 'utf8' : 'latin1')

      // Zip64 extended information overrides whichever fields were saturated,
      // in a fixed order with only the saturated ones present.
      const extra = buffer.subarray(
        nameStart + nameLength,
        nameStart + nameLength + extraLength,
      )
      let ex = 0
      while (ex + 4 <= extra.length) {
        const headerId = extra.readUInt16LE(ex)
        const dataSize = extra.readUInt16LE(ex + 2)
        if (headerId === 0x0001) {
          let field = ex + 4
          if (uncompressedSize === 0xffffffff && field + 8 <= extra.length) {
            uncompressedSize = Number(extra.readBigUInt64LE(field))
            field += 8
          }
          if (compressedSize === 0xffffffff && field + 8 <= extra.length) {
            compressedSize = Number(extra.readBigUInt64LE(field))
            field += 8
          }
          if (localHeaderOffset === 0xffffffff && field + 8 <= extra.length) {
            localHeaderOffset = Number(extra.readBigUInt64LE(field))
          }
          break
        }
        ex += 4 + dataSize
      }

      entries.push({
        name,
        method,
        compressedSize,
        uncompressedSize,
        localHeaderOffset,
        isDirectory: name.endsWith('/'),
      })

      pos = nameStart + nameLength + extraLength + commentLength
    }
    return entries
  } finally {
    await handle.close()
  }
}

/**
 * Guard against path traversal: an archive entry named `../../.ssh/authorized_keys`
 * must never resolve outside `destDir`.
 */
function safeJoin(destDir: string, name: string): string {
  const cleaned = normalize(name).replace(/^(\.\.[/\\])+/, '')
  const target = join(destDir, cleaned)
  if (target !== destDir && !target.startsWith(destDir + sep)) {
    throw new Error(`refusing to extract outside destination: ${name}`)
  }
  return target
}

export interface ExtractOptions {
  /** Return false to skip an entry entirely. */
  filter?: (entry: ZipEntry) => boolean
  onProgress?: (extracted: number, total: number) => void
}

/**
 * Extract to `destDir`, streaming entry by entry. Returns the absolute paths
 * written, so the caller can hand the directory straight to the export source.
 */
export async function extractZip(
  zipPath: string,
  destDir: string,
  options: ExtractOptions = {},
): Promise<Array<string>> {
  const entries = (await listZipEntries(zipPath)).filter(
    (entry) => !entry.isDirectory && (options.filter?.(entry) ?? true),
  )
  const handle = await open(zipPath, 'r')
  const written: Array<string> = []
  try {
    for (const entry of entries) {
      // The local header repeats the name/extra lengths; the payload follows it.
      const header = await readAt(handle, entry.localHeaderOffset, 30)
      if (header.length < 30 || header.readUInt32LE(0) !== SIG_LOCAL) {
        throw new Error(`corrupt local header for ${entry.name}`)
      }
      const dataOffset =
        entry.localHeaderOffset +
        30 +
        header.readUInt16LE(26) +
        header.readUInt16LE(28)

      const target = safeJoin(destDir, entry.name)
      await mkdir(dirname(target), { recursive: true })

      const source = handle.createReadStream({
        start: dataOffset,
        end: dataOffset + entry.compressedSize - 1,
        autoClose: false,
      })
      const sink = createWriteStream(target)

      if (entry.method === 0) {
        await pipeline(source, sink)
      } else if (entry.method === 8) {
        await pipeline(source, createInflateRaw(), sink)
      } else {
        source.destroy()
        sink.destroy()
        throw new Error(
          `unsupported compression method ${entry.method} for ${entry.name}`,
        )
      }

      written.push(target)
      options.onProgress?.(written.length, entries.length)
    }
  } finally {
    await handle.close()
  }
  return written
}

/** Small helper used by tests: read one entry fully into memory. */
export async function readZipEntry(
  zipPath: string,
  name: string,
): Promise<Buffer> {
  const entries = await listZipEntries(zipPath)
  const entry = entries.find((candidate) => candidate.name === name)
  if (!entry) throw new Error(`entry not found: ${name}`)
  const handle = await open(zipPath, 'r')
  try {
    const header = await readAt(handle, entry.localHeaderOffset, 30)
    const dataOffset =
      entry.localHeaderOffset +
      30 +
      header.readUInt16LE(26) +
      header.readUInt16LE(28)
    const raw = await readAt(handle, dataOffset, entry.compressedSize)
    if (entry.method === 0) return raw
    const chunks: Array<Buffer> = []
    await pipeline(
      Readable.from(raw),
      createInflateRaw(),
      async function* (stream) {
        for await (const chunk of stream) chunks.push(chunk as Buffer)
      },
    )
    return Buffer.concat(chunks)
  } finally {
    await handle.close()
  }
}
