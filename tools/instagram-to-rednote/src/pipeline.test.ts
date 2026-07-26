import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { run, selectPosts } from './pipeline.ts'
import { StateStore } from './state.ts'
import { baseLimits } from './config.ts'
import { setLogLevel } from './util/log.ts'
import type { Config } from './config.ts'
import type {
  PublishResult,
  PublishTarget,
  SourcePost,
  XhsDraft,
} from './types.ts'

setLogLevel('silent')

function config(overrides: Partial<Config> = {}): Config {
  return {
    workDir: '/tmp/ig2xhs-test',
    source: { kind: 'export', root: '/tmp/nowhere' },
    publish: {
      mode: 'dry-run',
      headless: true,
      delaySeconds: 0,
      jitterSeconds: 0,
      timeoutMs: 1000,
    },
    transform: {
      carouselStrategy: 'images-first',
      mentions: 'strip-marker',
      extraTopics: [],
      limits: baseLimits(),
    },
    filter: { newestFirst: false, only: [] },
    ...overrides,
  }
}

function post(id: string, takenAt: string): SourcePost {
  return {
    id,
    caption: `caption ${id}`,
    takenAt,
    media: [{ kind: 'image', path: '/x.jpg' }],
  }
}

const posts = [
  post('ig:1', '2023-01-01T00:00:00.000Z'),
  post('ig:2', '2024-01-01T00:00:00.000Z'),
  post('ig:3', '2025-01-01T00:00:00.000Z'),
]

async function emptyState(): Promise<StateStore> {
  const dir = await mkdtemp(join(tmpdir(), 'ig2xhs-pipe-'))
  const store = new StateStore(join(dir, 'state.json'))
  await store.load()
  return store
}

describe('selectPosts', () => {
  it('returns everything oldest first by default', async () => {
    const { queue } = selectPosts(posts, config(), await emptyState())
    expect(queue.map((p) => p.id)).toEqual(['ig:1', 'ig:2', 'ig:3'])
  })

  it('reverses order with newestFirst', async () => {
    const { queue } = selectPosts(
      posts,
      config({ filter: { newestFirst: true, only: [] } }),
      await emptyState(),
    )
    expect(queue.map((p) => p.id)).toEqual(['ig:3', 'ig:2', 'ig:1'])
  })

  it('filters by since and until inclusively', async () => {
    const { queue } = selectPosts(
      posts,
      config({
        filter: {
          newestFirst: false,
          only: [],
          since: '2024-01-01T00:00:00.000Z',
          until: '2024-12-31T23:59:59.999Z',
        },
      }),
      await emptyState(),
    )
    expect(queue.map((p) => p.id)).toEqual(['ig:2'])
  })

  it('applies limit after ordering', async () => {
    const { queue } = selectPosts(
      posts,
      config({ filter: { newestFirst: true, only: [], limit: 2 } }),
      await emptyState(),
    )
    expect(queue.map((p) => p.id)).toEqual(['ig:3', 'ig:2'])
  })

  it('accepts ids with or without the source prefix in --only', async () => {
    const { queue } = selectPosts(
      posts,
      config({ filter: { newestFirst: false, only: ['ig:1', '3'] } }),
      await emptyState(),
    )
    expect(queue.map((p) => p.id)).toEqual(['ig:1', 'ig:3'])
  })

  it('excludes posts already published and reports the count', async () => {
    const state = await emptyState()
    await state.record('ig:2', { status: 'published' })
    const { queue, alreadyDone } = selectPosts(posts, config(), state)
    expect(queue.map((p) => p.id)).toEqual(['ig:1', 'ig:3'])
    expect(alreadyDone).toBe(1)
  })

  it('re-queues a post that previously failed', async () => {
    const state = await emptyState()
    await state.record('ig:2', { status: 'failed', error: 'boom' })
    const { queue } = selectPosts(posts, config(), state)
    expect(queue.map((p) => p.id)).toContain('ig:2')
  })

  it('applies limit after the published filter, not before', async () => {
    const state = await emptyState()
    await state.record('ig:1', { status: 'published' })
    const { queue } = selectPosts(
      posts,
      config({ filter: { newestFirst: false, only: [], limit: 2 } }),
      state,
    )
    expect(queue.map((p) => p.id)).toEqual(['ig:2', 'ig:3'])
  })
})

class FakeTarget implements PublishTarget {
  readonly name = 'fake'
  published: Array<XhsDraft> = []
  #result: (draft: XhsDraft) => PublishResult

  constructor(result: (draft: XhsDraft) => PublishResult) {
    this.#result = result
  }

  async publish(draft: XhsDraft): Promise<PublishResult> {
    this.published.push(draft)
    return this.#result(draft)
  }

  async close(): Promise<void> {}
}

/** Build a real on-disk export so `run` exercises the whole path. */
async function fixtureExport(count: number): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'ig2xhs-run-'))
  const { mkdir } = await import('node:fs/promises')
  await mkdir(join(root, 'content'), { recursive: true })
  await mkdir(join(root, 'media'), { recursive: true })
  const entries = []
  for (let i = 0; i < count; i++) {
    await writeFile(join(root, 'media', `p${i}.jpg`), 'bytes')
    entries.push({
      title: `Post ${i}. Body text.`,
      creation_timestamp: 1_600_000_000 + i * 86_400,
      media: [
        {
          uri: `media/p${i}.jpg`,
          creation_timestamp: 1_600_000_000 + i * 86_400,
        },
      ],
    })
  }
  await writeFile(
    join(root, 'content', 'posts_1.json'),
    JSON.stringify(entries),
  )
  return root
}

describe('run', () => {
  it('publishes every post and records them as published', async () => {
    const root = await fixtureExport(3)
    const workDir = await mkdtemp(join(tmpdir(), 'ig2xhs-work-'))
    const target = new FakeTarget(() => ({ ok: true, noteId: 'note' }))

    const summary = await run(
      config({
        workDir,
        source: { kind: 'export', root },
        publish: { ...config().publish, mode: 'publish' },
      }),
      target,
    )

    expect(summary.published).toBe(3)
    expect(target.published).toHaveLength(3)
    // Oldest first.
    expect(target.published[0]?.title).toBe('Post 0')

    const state = new StateStore(join(workDir, 'state.json'))
    await state.load()
    expect(state.countByStatus().published).toBe(3)
  })

  it('is idempotent: a second run publishes nothing new', async () => {
    const root = await fixtureExport(2)
    const workDir = await mkdtemp(join(tmpdir(), 'ig2xhs-work-'))
    const cfg = config({
      workDir,
      source: { kind: 'export', root },
      publish: { ...config().publish, mode: 'publish' },
    })

    await run(cfg, new FakeTarget(() => ({ ok: true })))
    const second = new FakeTarget(() => ({ ok: true }))
    const summary = await run(cfg, second)

    expect(second.published).toHaveLength(0)
    expect(summary.alreadyDone).toBe(2)
  })

  it('does not mark drafts or dry runs as published', async () => {
    const root = await fixtureExport(2)
    const workDir = await mkdtemp(join(tmpdir(), 'ig2xhs-work-'))
    const cfg = config({ workDir, source: { kind: 'export', root } })

    const summary = await run(
      cfg,
      new FakeTarget(() => ({ ok: true, skipped: true })),
    )
    expect(summary.skipped).toBe(2)

    const state = new StateStore(join(workDir, 'state.json'))
    await state.load()
    expect(state.countByStatus().published).toBe(0)
    expect(state.countByStatus().pending).toBe(2)
  })

  it('records a failure and keeps going', async () => {
    const root = await fixtureExport(3)
    const workDir = await mkdtemp(join(tmpdir(), 'ig2xhs-work-'))
    let call = 0
    const target = new FakeTarget(() => {
      call++
      return call === 2 ? { ok: false, error: 'upload rejected' } : { ok: true }
    })

    const summary = await run(
      config({
        workDir,
        source: { kind: 'export', root },
        publish: { ...config().publish, mode: 'publish' },
      }),
      target,
    )

    expect(summary.published).toBe(2)
    expect(summary.failed).toBe(1)

    const state = new StateStore(join(workDir, 'state.json'))
    await state.load()
    const failed = state.entries().filter(([, r]) => r.status === 'failed')
    expect(failed).toHaveLength(1)
    expect(failed[0]?.[1].error).toBe('upload rejected')
  })

  it('stops at maxPerRun', async () => {
    const root = await fixtureExport(5)
    const workDir = await mkdtemp(join(tmpdir(), 'ig2xhs-work-'))
    const target = new FakeTarget(() => ({ ok: true }))

    const summary = await run(
      config({
        workDir,
        source: { kind: 'export', root },
        publish: { ...config().publish, mode: 'publish', maxPerRun: 2 },
      }),
      target,
    )

    expect(summary.published).toBe(2)
    expect(target.published).toHaveLength(2)
  })
})
