import { describe, expect, it, vi } from 'vitest'
import { normaliseGraphNode, readInstagramGraph } from './instagram-graph.ts'
import { setLogLevel } from '../util/log.ts'

setLogLevel('silent')

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

describe('normaliseGraphNode', () => {
  it('normalises a single image', () => {
    const post = normaliseGraphNode({
      id: '123',
      caption: 'hello',
      media_type: 'IMAGE',
      media_url: 'https://cdn/photo.jpg',
      permalink: 'https://instagram.com/p/abc',
      timestamp: '2024-05-01T10:00:00+0000',
    })
    expect(post?.id).toBe('ig:123')
    expect(post?.media).toEqual([
      { kind: 'image', url: 'https://cdn/photo.jpg' },
    ])
    expect(post?.takenAt).toBe('2024-05-01T10:00:00.000Z')
  })

  it('flattens carousel children and ignores the parent media_url', () => {
    const post = normaliseGraphNode({
      id: '9',
      media_type: 'CAROUSEL_ALBUM',
      media_url: 'https://cdn/cover.jpg',
      timestamp: '2024-05-01T10:00:00+0000',
      children: {
        data: [
          { id: 'a', media_type: 'IMAGE', media_url: 'https://cdn/a.jpg' },
          { id: 'b', media_type: 'VIDEO', media_url: 'https://cdn/b.mp4' },
        ],
      },
    })
    expect(post?.media).toEqual([
      { kind: 'image', url: 'https://cdn/a.jpg' },
      { kind: 'video', url: 'https://cdn/b.mp4' },
    ])
  })

  it('drops nodes with no usable media', () => {
    expect(normaliseGraphNode({ id: '1', media_type: 'IMAGE' })).toBeUndefined()
    expect(
      normaliseGraphNode({ media_type: 'IMAGE', media_url: 'x' }),
    ).toBeUndefined()
  })

  it('defaults a missing caption to an empty string', () => {
    const post = normaliseGraphNode({
      id: '1',
      media_type: 'IMAGE',
      media_url: 'https://cdn/a.jpg',
      timestamp: '2024-05-01T10:00:00+0000',
    })
    expect(post?.caption).toBe('')
  })
})

describe('readInstagramGraph', () => {
  it('follows paging and returns posts oldest first', async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        jsonResponse({
          data: [
            {
              id: '2',
              media_type: 'IMAGE',
              media_url: 'https://cdn/2.jpg',
              timestamp: '2024-05-02T00:00:00+0000',
            },
          ],
          paging: { next: 'https://graph.instagram.com/next-page' },
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          data: [
            {
              id: '1',
              media_type: 'IMAGE',
              media_url: 'https://cdn/1.jpg',
              timestamp: '2024-05-01T00:00:00+0000',
            },
          ],
        }),
      )

    const posts = await readInstagramGraph({ accessToken: 't', fetchImpl })

    expect(fetchImpl).toHaveBeenCalledTimes(2)
    expect(posts.map((p) => p.id)).toEqual(['ig:1', 'ig:2'])
  })

  it('stops paging once maxPosts is reached', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      jsonResponse({
        data: [
          {
            id: 'a',
            media_type: 'IMAGE',
            media_url: 'https://cdn/a.jpg',
            timestamp: '2024-05-01T00:00:00+0000',
          },
        ],
        paging: { next: 'https://graph.instagram.com/next' },
      }),
    )

    const posts = await readInstagramGraph({
      accessToken: 't',
      maxPosts: 1,
      fetchImpl,
    })
    expect(posts).toHaveLength(1)
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })

  it('fails immediately on an auth error rather than retrying', async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValue(
        jsonResponse(
          { error: { message: 'Invalid OAuth access token', code: 190 } },
          400,
        ),
      )

    await expect(
      readInstagramGraph({ accessToken: 'bad', fetchImpl }),
    ).rejects.toThrow(/Invalid OAuth access token/)
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })

  it('retries a 500 and then succeeds', async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({}, 500))
      .mockResolvedValueOnce(
        jsonResponse({
          data: [
            {
              id: '1',
              media_type: 'IMAGE',
              media_url: 'https://cdn/1.jpg',
              timestamp: '2024-05-01T00:00:00+0000',
            },
          ],
        }),
      )

    const posts = await readInstagramGraph({ accessToken: 't', fetchImpl })
    expect(posts).toHaveLength(1)
    expect(fetchImpl).toHaveBeenCalledTimes(2)
  })
})
