import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { StateStore, parseState } from './state.ts'

async function tempStatePath(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'ig2xhs-state-'))
  return join(dir, 'state.json')
}

describe('StateStore', () => {
  it('starts empty when the file does not exist', async () => {
    const store = new StateStore(await tempStatePath())
    await store.load()
    expect(store.entries()).toEqual([])
    expect(store.isPublished('ig:1')).toBe(false)
  })

  it('persists a published marker across instances', async () => {
    const path = await tempStatePath()
    const first = new StateStore(path)
    await first.load()
    await first.record('ig:1', {
      status: 'published',
      noteId: 'abc',
      title: 'hi',
    })

    const second = new StateStore(path)
    await second.load()
    expect(second.isPublished('ig:1')).toBe(true)
    expect(second.get('ig:1')?.noteId).toBe('abc')
  })

  it('increments attempts on each record', async () => {
    const store = new StateStore(await tempStatePath())
    await store.load()
    await store.record('ig:1', { status: 'failed', error: 'first' })
    await store.record('ig:1', { status: 'failed', error: 'second' })
    expect(store.get('ig:1')?.attempts).toBe(2)
  })

  it('counts by status', async () => {
    const store = new StateStore(await tempStatePath())
    await store.load()
    await store.record('a', { status: 'published' })
    await store.record('b', { status: 'failed' })
    await store.record('c', { status: 'skipped' })
    await store.record('d', { status: 'pending' })
    expect(store.countByStatus()).toEqual({
      published: 1,
      failed: 1,
      skipped: 1,
      pending: 1,
    })
  })

  it('writes valid JSON that round-trips', async () => {
    const path = await tempStatePath()
    const store = new StateStore(path)
    await store.load()
    await store.record('ig:1', { status: 'published' })
    const parsed: unknown = JSON.parse(await readFile(path, 'utf8'))
    expect((parsed as { version?: number }).version).toBe(1)
  })

  it('leaves no temp file behind', async () => {
    const path = await tempStatePath()
    const store = new StateStore(path)
    await store.load()
    await store.record('ig:1', { status: 'published' })
    const { readdir } = await import('node:fs/promises')
    const files = await readdir(join(path, '..'))
    expect(files.filter((f) => f.endsWith('.tmp'))).toEqual([])
  })

  it('throws rather than silently forgetting a corrupt state file', async () => {
    const path = await tempStatePath()
    await writeFile(path, '{ this is not json')
    const store = new StateStore(path)
    // Forgetting would mean re-publishing everything — loud failure is correct.
    await expect(store.load()).rejects.toThrow()
  })
})

describe('parseState', () => {
  it('defaults unknown statuses to pending instead of dropping the entry', () => {
    const state = parseState(
      JSON.stringify({ posts: { a: { status: 'weird' } } }),
    )
    expect(state.posts.a?.status).toBe('pending')
  })

  it('ignores non-object entries', () => {
    const state = parseState(
      JSON.stringify({ posts: { a: 'nope', b: { status: 'published' } } }),
    )
    expect(Object.keys(state.posts)).toEqual(['b'])
  })

  it('tolerates a missing posts key', () => {
    expect(parseState('{}').posts).toEqual({})
  })

  it('rejects a non-object payload', () => {
    expect(() => parseState('[]')).toThrow()
  })
})
