import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  exportPostId,
  parsePostsJson,
  readInstagramExport,
} from './instagram-export.ts'
import { setLogLevel } from '../util/log.ts'

setLogLevel('silent')

describe('parsePostsJson', () => {
  it('reads the caption from media[0].title for a single-media post', () => {
    const raw = JSON.stringify([
      {
        media: [
          {
            uri: 'media/posts/202405/photo.jpg',
            creation_timestamp: 1714521600,
            title: 'Single photo caption',
          },
        ],
      },
    ])
    const parsed = parsePostsJson(raw)
    expect(parsed).toHaveLength(1)
    expect(parsed[0]?.post.caption).toBe('Single photo caption')
    expect(parsed[0]?.mediaUris).toEqual(['media/posts/202405/photo.jpg'])
  })

  it('prefers the post-level title for a carousel', () => {
    const raw = JSON.stringify([
      {
        title: 'Carousel caption',
        creation_timestamp: 1714521600,
        media: [
          { uri: 'media/posts/a.jpg', title: '' },
          { uri: 'media/posts/b.jpg', title: '' },
        ],
      },
    ])
    const parsed = parsePostsJson(raw)
    expect(parsed[0]?.post.caption).toBe('Carousel caption')
    expect(parsed[0]?.mediaUris).toHaveLength(2)
  })

  it('repairs mojibake captions', () => {
    const broken = Buffer.from('日常记录 café', 'utf8').toString('latin1')
    const raw = JSON.stringify([
      { media: [{ uri: 'media/a.jpg', title: broken, creation_timestamp: 1 }] },
    ])
    expect(parsePostsJson(raw)[0]?.post.caption).toBe('日常记录 café')
  })

  it('falls back to the earliest media timestamp when the post has none', () => {
    const raw = JSON.stringify([
      {
        media: [
          { uri: 'media/a.jpg', creation_timestamp: 2000 },
          { uri: 'media/b.jpg', creation_timestamp: 1000 },
        ],
      },
    ])
    expect(parsePostsJson(raw)[0]?.post.takenAt).toBe(
      new Date(1000 * 1000).toISOString(),
    )
  })

  it('accepts a wrapped { posts: [...] } payload', () => {
    const raw = JSON.stringify({
      posts: [
        { media: [{ uri: 'media/a.jpg', creation_timestamp: 1, title: 'x' }] },
      ],
    })
    expect(parsePostsJson(raw)).toHaveLength(1)
  })

  it('ignores entries with no media and tolerates junk', () => {
    const raw = JSON.stringify([{ media: [] }, null, 'nope', { media: [{}] }])
    expect(parsePostsJson(raw)).toHaveLength(0)
  })

  it('produces stable ids across parses', () => {
    const raw = JSON.stringify([
      {
        media: [
          { uri: 'media/a.jpg', creation_timestamp: 1714521600, title: 'x' },
        ],
      },
    ])
    expect(parsePostsJson(raw)[0]?.post.id).toBe(
      parsePostsJson(raw)[0]?.post.id,
    )
    expect(parsePostsJson(raw)[0]?.post.id).toBe(
      exportPostId('media/a.jpg', 1714521600),
    )
  })
})

async function buildExport(layout: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'ig-export-'))
  const jsonDir = join(root, layout)
  await mkdir(jsonDir, { recursive: true })
  await mkdir(join(root, 'media', 'posts'), { recursive: true })
  await writeFile(join(root, 'media', 'posts', 'a.jpg'), 'image-bytes')
  await writeFile(join(root, 'media', 'posts', 'clip.mp4'), 'video-bytes')

  await writeFile(
    join(jsonDir, 'posts_1.json'),
    JSON.stringify([
      {
        title: 'Newer post',
        creation_timestamp: 1714521600,
        media: [{ uri: 'media/posts/a.jpg', creation_timestamp: 1714521600 }],
      },
      {
        creation_timestamp: 1614521600,
        media: [
          {
            uri: 'media/posts/clip.mp4',
            creation_timestamp: 1614521600,
            title: 'Older reel',
          },
        ],
      },
      {
        title: 'Missing media',
        creation_timestamp: 1714521700,
        media: [{ uri: 'media/posts/gone.jpg' }],
      },
    ]),
  )
  return root
}

describe('readInstagramExport', () => {
  it('reads the modern layout, oldest first, resolving media paths', async () => {
    const root = await buildExport('your_instagram_activity/media')
    const posts = await readInstagramExport({ root })

    expect(posts).toHaveLength(2)
    expect(posts[0]?.caption).toBe('Older reel')
    expect(posts[0]?.media[0]?.kind).toBe('video')
    expect(posts[1]?.caption).toBe('Newer post')
    expect(posts[1]?.media[0]?.path).toBe(join(root, 'media', 'posts', 'a.jpg'))
  })

  it('reads the legacy content/ layout too', async () => {
    const root = await buildExport('content')
    const posts = await readInstagramExport({ root })
    expect(posts).toHaveLength(2)
  })

  it('skips posts whose media files are absent from the export', async () => {
    const root = await buildExport('content')
    const posts = await readInstagramExport({ root })
    expect(posts.some((p) => p.caption === 'Missing media')).toBe(false)
  })

  it('throws a directed error when no posts index exists', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ig-empty-'))
    await expect(readInstagramExport({ root })).rejects.toThrow(
      /no posts_<n>\.json/,
    )
  })
})
