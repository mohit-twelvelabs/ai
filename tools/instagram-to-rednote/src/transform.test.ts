import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { buildCopy, selectMedia, transformPost } from './transform.ts'
import { defaultLimits } from './limits.ts'
import { graphemeLength } from './util/text.ts'
import type { SourcePost } from './types.ts'

const limits = defaultLimits()

function post(overrides: Partial<SourcePost> = {}): SourcePost {
  return {
    id: 'ig:1',
    caption: 'A caption.',
    takenAt: '2024-05-01T00:00:00.000Z',
    media: [{ kind: 'image', path: '/tmp/x.jpg' }],
    ...overrides,
  }
}

describe('buildCopy', () => {
  it('derives the title from the first sentence', () => {
    const copy = buildCopy('Sunset in Lisbon. It was warm.\n\n#travel', limits)
    expect(copy.title).toBe('Sunset in Lisbon')
    expect(copy.body).toContain('Sunset in Lisbon. It was warm.')
    expect(copy.topics).toEqual(['travel'])
  })

  it('appends topics as a trailing line', () => {
    const copy = buildCopy('Hi.\n\n#a #b', limits)
    expect(copy.body.endsWith('#a #b')).toBe(true)
  })

  it('never exceeds the title limit', () => {
    const copy = buildCopy('x'.repeat(200), limits)
    expect(graphemeLength(copy.title)).toBeLessThanOrEqual(limits.titleMaxChars)
  })

  it('never exceeds the body limit, and keeps the topics when truncating', () => {
    const copy = buildCopy(`${'字'.repeat(2000)}\n\n#tag`, limits)
    expect(graphemeLength(copy.body)).toBeLessThanOrEqual(limits.bodyMaxChars)
    expect(copy.body.endsWith('#tag')).toBe(true)
    expect(copy.warnings.some((w) => w.includes('body truncated'))).toBe(true)
  })

  it('caps the number of topics', () => {
    const tags = Array.from({ length: 30 }, (_, i) => `#t${i}`).join(' ')
    const copy = buildCopy(`Hi.\n\n${tags}`, limits)
    expect(copy.topics).toHaveLength(limits.maxTopics)
    expect(copy.warnings.some((w) => w.includes('topic limit'))).toBe(true)
  })

  it('falls back to a placeholder title for a caption with no words', () => {
    const copy = buildCopy('#onlytags', limits)
    expect(copy.title).toBe('Instagram repost')
  })

  it('handles a completely empty caption', () => {
    const copy = buildCopy('', limits)
    expect(copy.title).toBe('Instagram repost')
    expect(copy.body).toBe('')
    expect(copy.topics).toEqual([])
  })

  it('adds the footer and extra topics', () => {
    const copy = buildCopy('Hi.', limits, {
      footer: 'from Instagram',
      extraTopics: ['mybrand'],
    })
    expect(copy.body).toContain('from Instagram')
    expect(copy.topics).toEqual(['mybrand'])
  })

  it('does not double-count a tag supplied both inline and as an extra topic', () => {
    const copy = buildCopy('Hi.\n\n#mybrand', limits, {
      extraTopics: ['MyBrand'],
    })
    expect(copy.topics).toEqual(['mybrand'])
  })
})

describe('selectMedia', () => {
  it('returns an image note for an all-image carousel', () => {
    const selection = selectMedia(
      post({ media: [{ kind: 'image' }, { kind: 'image' }] }),
      'images-first',
    )
    expect(selection?.kind).toBe('image')
    expect(selection?.media).toHaveLength(2)
  })

  it('returns a video note for a single video', () => {
    const selection = selectMedia(
      post({ media: [{ kind: 'video' }] }),
      'images-first',
    )
    expect(selection?.kind).toBe('video')
  })

  it('keeps images from a mixed carousel by default and warns', () => {
    const selection = selectMedia(
      post({ media: [{ kind: 'image' }, { kind: 'video' }] }),
      'images-first',
    )
    expect(selection?.kind).toBe('image')
    expect(selection?.media).toHaveLength(1)
    expect(selection?.warnings[0]).toContain('dropped 1 video')
  })

  it('keeps the video from a mixed carousel under video-first', () => {
    const selection = selectMedia(
      post({ media: [{ kind: 'image' }, { kind: 'video' }] }),
      'video-first',
    )
    expect(selection?.kind).toBe('video')
    expect(selection?.warnings[0]).toContain('dropped 1 image')
  })

  it('skips a mixed carousel entirely under skip', () => {
    expect(
      selectMedia(
        post({ media: [{ kind: 'image' }, { kind: 'video' }] }),
        'skip',
      ),
    ).toBeUndefined()
  })

  it('returns undefined when there is no media', () => {
    expect(selectMedia(post({ media: [] }), 'images-first')).toBeUndefined()
  })
})

describe('transformPost', () => {
  it('produces a draft from local files', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ig2xhs-'))
    const image = join(dir, 'photo.jpg')
    await writeFile(image, 'not-a-real-jpeg-but-non-empty')

    const draft = await transformPost(
      post({
        caption: 'Beach day. So good.\n\n#summer',
        media: [{ kind: 'image', path: image }],
      }),
      { limits, media: { cacheDir: join(dir, 'cache'), limits } },
    )

    expect(draft).toBeDefined()
    expect(draft?.kind).toBe('image')
    expect(draft?.title).toBe('Beach day')
    expect(draft?.topics).toEqual(['summer'])
    expect(draft?.mediaPaths).toEqual([image])
  })

  it('caps images at the per-note limit', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ig2xhs-'))
    const media = []
    for (let i = 0; i < limits.maxImages + 4; i++) {
      const path = join(dir, `p${i}.jpg`)
      await writeFile(path, 'x')
      media.push({ kind: 'image' as const, path })
    }

    const draft = await transformPost(post({ media }), {
      limits,
      media: { cacheDir: join(dir, 'cache'), limits },
    })

    expect(draft?.mediaPaths).toHaveLength(limits.maxImages)
    expect(draft?.warnings.some((w) => w.includes('per-note limit'))).toBe(true)
  })

  it('drops an oversized file and reports why', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ig2xhs-'))
    const small = join(dir, 'ok.jpg')
    const big = join(dir, 'big.mp4')
    await writeFile(small, 'x')
    await writeFile(big, 'y'.repeat(200))

    const tightLimits = { ...limits, videoMaxBytes: 10 }
    const draft = await transformPost(
      post({ media: [{ kind: 'video', path: big }] }),
      {
        limits: tightLimits,
        media: { cacheDir: join(dir, 'cache'), limits: tightLimits },
      },
    )

    // All media dropped -> nothing publishable.
    expect(draft).toBeUndefined()
  })

  it('drops an unconvertible image but keeps the rest of the post', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ig2xhs-'))
    const good = join(dir, 'ok.jpg')
    // A .heic needs converting, and this one is not decodable — that must cost
    // one file, not the whole post.
    const broken = join(dir, 'broken.heic')
    await writeFile(good, 'x')
    await writeFile(broken, 'definitely not heic')

    const draft = await transformPost(
      post({
        media: [
          { kind: 'image', path: good },
          { kind: 'image', path: broken },
        ],
      }),
      { limits, media: { cacheDir: join(dir, 'cache'), limits } },
    )

    expect(draft?.mediaPaths).toEqual([good])
    expect(
      draft?.warnings.some((w) => w.includes('could not be prepared')),
    ).toBe(true)
  })

  it('returns undefined when the post has no usable media', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ig2xhs-'))
    const draft = await transformPost(post({ media: [] }), {
      limits,
      media: { cacheDir: dir, limits },
    })
    expect(draft).toBeUndefined()
  })

  it('applies a rewrite hook over the derived copy', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ig2xhs-'))
    const image = join(dir, 'photo.jpg')
    await writeFile(image, 'x')

    const draft = await transformPost(
      post({ caption: 'Beach day.', media: [{ kind: 'image', path: image }] }),
      {
        limits,
        media: { cacheDir: join(dir, 'cache'), limits },
        rewrite: async (_post, copy) => ({
          ...copy,
          title: '海边的一天',
          topics: ['海边'],
        }),
      },
    )

    expect(draft?.title).toBe('海边的一天')
    expect(draft?.topics).toEqual(['海边'])
  })
})
