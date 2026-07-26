import { describe, expect, it } from 'vitest'
import { splitBodyAndTopics } from './xhs-web.ts'
import { mergeSelectors, DEFAULT_SELECTORS } from './selectors.ts'
import type { XhsDraft } from '../types.ts'

function draft(overrides: Partial<XhsDraft> = {}): XhsDraft {
  return {
    sourceId: 'ig:1',
    kind: 'image',
    title: 'Title',
    body: 'Body text',
    topics: [],
    mediaPaths: ['/tmp/a.jpg'],
    takenAt: '2024-05-01T00:00:00.000Z',
    warnings: [],
    ...overrides,
  }
}

describe('splitBodyAndTopics', () => {
  it('peels the trailing topic line off the body', () => {
    const result = splitBodyAndTopics(
      draft({
        body: 'Beach day\n\n#summer #beach',
        topics: ['summer', 'beach'],
      }),
    )
    expect(result.prose).toBe('Beach day')
    expect(result.topics).toEqual(['summer', 'beach'])
  })

  it('leaves the body alone when there are no topics', () => {
    const result = splitBodyAndTopics(draft({ body: 'Just prose' }))
    expect(result.prose).toBe('Just prose')
    expect(result.topics).toEqual([])
  })

  it('does not cut anything when the body does not end with the topic line', () => {
    // A translator may have reordered things; never chop real prose.
    const result = splitBodyAndTopics(
      draft({ body: '#summer at the start', topics: ['summer'] }),
    )
    expect(result.prose).toBe('#summer at the start')
    expect(result.topics).toEqual(['summer'])
  })

  it('does not mistake a similar suffix for the topic line', () => {
    const result = splitBodyAndTopics(
      draft({ body: 'text #summertime', topics: ['summer'] }),
    )
    expect(result.prose).toBe('text #summertime')
  })
})

describe('mergeSelectors', () => {
  it('returns the defaults when there are no overrides', () => {
    expect(mergeSelectors(undefined)).toBe(DEFAULT_SELECTORS)
  })

  it('puts overrides first but keeps the defaults as fallbacks', () => {
    const merged = mergeSelectors({ titleInput: ['#my-title'] })
    expect(merged.titleInput[0]).toBe('#my-title')
    expect(merged.titleInput).toEqual(
      expect.arrayContaining(DEFAULT_SELECTORS.titleInput),
    )
  })

  it('ignores empty override arrays', () => {
    const merged = mergeSelectors({ titleInput: [] })
    expect(merged.titleInput).toEqual(DEFAULT_SELECTORS.titleInput)
  })

  it('leaves untouched keys alone', () => {
    const merged = mergeSelectors({ titleInput: ['#x'] })
    expect(merged.publishButton).toEqual(DEFAULT_SELECTORS.publishButton)
  })
})
