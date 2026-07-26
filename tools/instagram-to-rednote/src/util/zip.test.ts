import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { deflateRawSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import { extractZip, listZipEntries, readZipEntry } from './zip.ts'

/** CRC-32, needed because a zip reader is entitled to reject a bad checksum. */
function crc32(buffer: Buffer): number {
  let crc = ~0
  for (const byte of buffer) {
    crc ^= byte
    for (let bit = 0; bit < 8; bit++) {
      crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1))
    }
  }
  return ~crc >>> 0
}

interface Entry {
  name: string
  data: Buffer
  /** 8 = deflate, 0 = store. */
  method?: 0 | 8
}

/** Build a minimal but spec-valid zip, so the reader is tested against real bytes. */
function makeZip(entries: Array<Entry>): Buffer {
  const locals: Array<Buffer> = []
  const centrals: Array<Buffer> = []
  let offset = 0

  for (const entry of entries) {
    const method = entry.method ?? 8
    const payload = method === 8 ? deflateRawSync(entry.data) : entry.data
    const name = Buffer.from(entry.name, 'utf8')
    const crc = crc32(entry.data)

    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0x0800, 6) // UTF-8 names
    local.writeUInt16LE(method, 8)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(payload.length, 18)
    local.writeUInt32LE(entry.data.length, 22)
    local.writeUInt16LE(name.length, 26)
    locals.push(local, name, payload)

    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(0x0800, 8)
    central.writeUInt16LE(method, 10)
    central.writeUInt32LE(crc, 16)
    central.writeUInt32LE(payload.length, 20)
    central.writeUInt32LE(entry.data.length, 24)
    central.writeUInt16LE(name.length, 28)
    central.writeUInt32LE(offset, 42)
    centrals.push(central, name)

    offset += local.length + name.length + payload.length
  }

  const centralBuffer = Buffer.concat(centrals)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(centralBuffer.length, 12)
  eocd.writeUInt32LE(offset, 16)

  return Buffer.concat([Buffer.concat(locals), centralBuffer, eocd])
}

async function writeZip(entries: Array<Entry>): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'ig2xhs-zip-'))
  const path = join(dir, 'export.zip')
  await writeFile(path, makeZip(entries))
  return path
}

describe('listZipEntries', () => {
  it('lists names and sizes', async () => {
    const path = await writeZip([
      { name: 'content/posts_1.json', data: Buffer.from('[]') },
      { name: 'media/a.jpg', data: Buffer.from('image') },
    ])
    const entries = await listZipEntries(path)
    expect(entries.map((e) => e.name)).toEqual([
      'content/posts_1.json',
      'media/a.jpg',
    ])
    expect(entries[1]?.uncompressedSize).toBe(5)
  })

  it('rejects a file that is not a zip', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ig2xhs-zip-'))
    const path = join(dir, 'nope.zip')
    await writeFile(path, 'definitely not a zip archive')
    await expect(listZipEntries(path)).rejects.toThrow(/not a zip file/)
  })
})

describe('extractZip', () => {
  it('extracts deflated and stored entries with byte-identical content', async () => {
    const json = Buffer.from(JSON.stringify([{ title: '日常记录' }]), 'utf8')
    const path = await writeZip([
      {
        name: 'your_instagram_activity/media/posts_1.json',
        data: json,
        method: 8,
      },
      {
        name: 'media/posts/a.jpg',
        data: Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
        method: 0,
      },
    ])
    const dest = join(path, '..', 'unpacked')

    const written = await extractZip(path, dest)

    expect(written).toHaveLength(2)
    const roundTripped = await readFile(
      join(dest, 'your_instagram_activity/media/posts_1.json'),
    )
    expect(roundTripped.equals(json)).toBe(true)
    const image = await readFile(join(dest, 'media/posts/a.jpg'))
    expect([...image]).toEqual([0xff, 0xd8, 0xff, 0xe0])
  })

  it('handles a zero-byte entry', async () => {
    const path = await writeZip([{ name: 'empty.txt', data: Buffer.alloc(0) }])
    const dest = join(path, '..', 'unpacked')
    await extractZip(path, dest)
    expect((await readFile(join(dest, 'empty.txt'))).length).toBe(0)
  })

  it('honours the filter and reports progress', async () => {
    const path = await writeZip([
      { name: 'keep.json', data: Buffer.from('{}') },
      { name: 'drop.bin', data: Buffer.from('x') },
    ])
    const dest = join(path, '..', 'unpacked')
    const progress: Array<[number, number]> = []

    const written = await extractZip(path, dest, {
      filter: (entry) => entry.name.endsWith('.json'),
      onProgress: (done, total) => progress.push([done, total]),
    })

    expect(written).toHaveLength(1)
    expect(progress).toEqual([[1, 1]])
  })

  it('refuses to write outside the destination', async () => {
    const path = await writeZip([
      { name: '../escape.txt', data: Buffer.from('x') },
    ])
    const dest = join(path, '..', 'unpacked')
    // The traversal prefix is stripped, so the file lands inside dest.
    const written = await extractZip(path, dest)
    expect(written[0]?.startsWith(dest)).toBe(true)
  })
})

describe('readZipEntry', () => {
  it('reads a single entry into memory', async () => {
    const path = await writeZip([
      { name: 'a.json', data: Buffer.from('{"a":1}') },
    ])
    expect((await readZipEntry(path, 'a.json')).toString('utf8')).toBe(
      '{"a":1}',
    )
  })

  it('throws for a missing entry', async () => {
    const path = await writeZip([{ name: 'a.json', data: Buffer.from('{}') }])
    await expect(readZipEntry(path, 'missing.json')).rejects.toThrow(
      /entry not found/,
    )
  })
})
