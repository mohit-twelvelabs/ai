import { describe, expect, it, vi } from 'vitest'
import { createTranslator, parseTranslation } from './translate.ts'
import { baseLimits } from './config.ts'
import { graphemeLength } from './util/text.ts'
import { setLogLevel } from './util/log.ts'
import type { SourcePost } from './types.ts'

setLogLevel('silent')

const limits = baseLimits()
const post: SourcePost = {
  id: 'ig:1',
  caption: 'Sunset in Lisbon. It was warm.',
  takenAt: '2024-05-01T00:00:00.000Z',
  media: [{ kind: 'image', path: '/x.jpg' }],
}
const original = {
  title: 'Sunset in Lisbon',
  body: 'Sunset in Lisbon.',
  topics: ['travel'],
}

function anthropicResponse(text: string, status = 200): Response {
  return new Response(JSON.stringify({ content: [{ type: 'text', text }] }), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

describe('parseTranslation', () => {
  it('parses a bare JSON object', () => {
    expect(
      parseTranslation('{"title":"标题","body":"正文","topics":["旅行"]}'),
    ).toEqual({
      title: '标题',
      body: '正文',
      topics: ['旅行'],
    })
  })

  it('parses JSON inside a fenced block', () => {
    const text =
      'Here you go:\n```json\n{"title":"标题","body":"正文","topics":[]}\n```'
    expect(parseTranslation(text)?.title).toBe('标题')
  })

  it('parses JSON surrounded by prose', () => {
    expect(
      parseTranslation('Sure! {"title":"a","body":"b"} Hope that helps.')?.body,
    ).toBe('b')
  })

  it('returns undefined for unparseable or incomplete output', () => {
    expect(parseTranslation('no json here')).toBeUndefined()
    expect(parseTranslation('{"title":"only"}')).toBeUndefined()
    expect(parseTranslation('{broken')).toBeUndefined()
  })

  it('drops non-string topics rather than failing', () => {
    expect(
      parseTranslation('{"title":"a","body":"b","topics":["ok",1,null]}')
        ?.topics,
    ).toEqual(['ok'])
  })
})

describe('createTranslator', () => {
  it('replaces the copy and merges topics', async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValue(
        anthropicResponse(
          '{"title":"里斯本的日落","body":"那天很温暖。","topics":["旅行日记"]}',
        ),
      )

    const translate = createTranslator({ apiKey: 'k', limits, fetchImpl })
    const result = await translate(post, original)

    expect(result.title).toBe('里斯本的日落')
    expect(result.body).toContain('那天很温暖。')
    // Model topics first, then the original hashtags.
    expect(result.topics).toEqual(['旅行日记', 'travel'])
    expect(result.body.endsWith('#旅行日记 #travel')).toBe(true)
  })

  it('keeps the original caption below the translation when asked', async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValue(
        anthropicResponse('{"title":"日落","body":"温暖。","topics":[]}'),
      )

    const translate = createTranslator({
      apiKey: 'k',
      limits,
      keepOriginal: true,
      fetchImpl,
    })
    const result = await translate(post, original)
    expect(result.body).toContain('Sunset in Lisbon.')
  })

  it('respects the title and body limits even if the model overruns', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      anthropicResponse(
        JSON.stringify({
          title: '标'.repeat(80),
          body: '文'.repeat(4000),
          topics: [],
        }),
      ),
    )

    const translate = createTranslator({ apiKey: 'k', limits, fetchImpl })
    const result = await translate(post, original)

    expect(graphemeLength(result.title)).toBeLessThanOrEqual(
      limits.titleMaxChars,
    )
    expect(graphemeLength(result.body)).toBeLessThanOrEqual(limits.bodyMaxChars)
  })

  it('falls back to the original copy on an API error', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify({ error: { message: 'overloaded' } }), {
        status: 529,
      }),
    )

    const translate = createTranslator({ apiKey: 'k', limits, fetchImpl })
    expect(await translate(post, original)).toEqual(original)
  })

  it('falls back when the network throws', async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockRejectedValue(new Error('ECONNRESET'))
    const translate = createTranslator({ apiKey: 'k', limits, fetchImpl })
    expect(await translate(post, original)).toEqual(original)
  })

  it('falls back when the model returns unusable output', async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValue(anthropicResponse('sorry, no'))
    const translate = createTranslator({ apiKey: 'k', limits, fetchImpl })
    expect(await translate(post, original)).toEqual(original)
  })

  it('does not call the API for an empty caption', async () => {
    const fetchImpl = vi.fn<typeof fetch>()
    const translate = createTranslator({ apiKey: 'k', limits, fetchImpl })
    await translate({ ...post, caption: '   ' }, original)
    expect(fetchImpl).not.toHaveBeenCalled()
  })
})
