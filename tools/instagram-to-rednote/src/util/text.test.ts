import { describe, expect, it } from 'vitest'
import {
  collapseBlankLines,
  firstSentence,
  fixMetaExportMojibake,
  graphemeLength,
  rewriteMentions,
  sanitizeTopic,
  splitCaption,
  truncateGraphemes,
} from './text.ts'

describe('graphemeLength', () => {
  it('counts CJK characters one each', () => {
    expect(graphemeLength('小红书')).toBe(3)
  })

  it('counts a multi-codepoint emoji as one character', () => {
    // Xiaohongshu's title counter agrees with this, String.length does not.
    expect('👨‍👩‍👧‍👦'.length).toBeGreaterThan(1)
    expect(graphemeLength('👨‍👩‍👧‍👦')).toBe(1)
    expect(graphemeLength('a👍🏽b')).toBe(3)
  })
})

describe('truncateGraphemes', () => {
  it('leaves short strings untouched', () => {
    expect(truncateGraphemes('hello', 20)).toBe('hello')
  })

  it('respects the limit measured in graphemes', () => {
    expect(
      graphemeLength(truncateGraphemes('小红书'.repeat(20), 20)),
    ).toBeLessThanOrEqual(20)
  })

  it('backs up to a word boundary rather than cutting a latin word', () => {
    expect(truncateGraphemes('sunset over the harbour', 12)).toBe('sunset over')
  })

  it('still cuts a single long word instead of returning nothing', () => {
    expect(truncateGraphemes('Llanfairpwllgwyngyll', 8)).toBe('Llanfair')
  })

  it('never splits an emoji into broken halves', () => {
    const out = truncateGraphemes('🎉🎉🎉🎉', 2)
    expect(out).toBe('🎉🎉')
  })

  it('returns empty for a non-positive limit', () => {
    expect(truncateGraphemes('anything', 0)).toBe('')
  })
})

describe('fixMetaExportMojibake', () => {
  it('repairs double-encoded UTF-8 from Meta exports', () => {
    // What "小红书" looks like in a raw posts_1.json.
    const broken = Buffer.from('小红书', 'utf8').toString('latin1')
    expect(fixMetaExportMojibake(broken)).toBe('小红书')
  })

  it('repairs accented latin text', () => {
    const broken = Buffer.from('café ☕', 'utf8').toString('latin1')
    expect(fixMetaExportMojibake(broken)).toBe('café ☕')
  })

  it('leaves already-correct text alone', () => {
    expect(fixMetaExportMojibake('naïve café 小红书')).toBe('naïve café 小红书')
    expect(fixMetaExportMojibake('plain ascii')).toBe('plain ascii')
  })
})

describe('splitCaption', () => {
  it('removes a trailing hashtag block and collects the tags', () => {
    const result = splitCaption(
      'Sunset in Lisbon.\n\n#travel #portugal #sunset',
    )
    expect(result.text).toBe('Sunset in Lisbon.')
    expect(result.tags).toEqual(['travel', 'portugal', 'sunset'])
  })

  it('keeps inline hashtag words but drops the marker', () => {
    const result = splitCaption('having #fun at the beach')
    expect(result.text).toBe('having fun at the beach')
    expect(result.tags).toEqual(['fun'])
  })

  it('dedupes tags case-insensitively, keeping first casing', () => {
    const result = splitCaption('a\n\n#Travel #travel #TRAVEL')
    expect(result.tags).toEqual(['Travel'])
  })

  it('handles CJK and underscored tags', () => {
    const result = splitCaption('记录一下\n\n#日常记录 #city_walk')
    expect(result.tags).toEqual(['日常记录', 'city_walk'])
  })

  it('keeps a hashtag block that is followed by prose', () => {
    const result = splitCaption('#throwback\nto a good day')
    expect(result.text).toBe('throwback\nto a good day')
    expect(result.tags).toEqual(['throwback'])
  })

  it('handles a caption that is only hashtags', () => {
    const result = splitCaption('#one #two')
    expect(result.text).toBe('')
    expect(result.tags).toEqual(['one', 'two'])
  })

  it('handles an empty caption', () => {
    expect(splitCaption('')).toEqual({ text: '', tags: [] })
  })
})

describe('rewriteMentions', () => {
  it('strips the marker by default mode', () => {
    expect(rewriteMentions('shot by @somephotographer', 'strip-marker')).toBe(
      'shot by somephotographer',
    )
  })

  it('removes mentions entirely when asked', () => {
    expect(rewriteMentions('thanks @a and @b', 'remove')).toBe('thanks  and')
  })

  it('keeps them when asked', () => {
    expect(rewriteMentions('hi @there', 'keep')).toBe('hi @there')
  })
})

describe('firstSentence', () => {
  it('splits on western terminators', () => {
    expect(firstSentence('One thing. Then another.')).toBe('One thing')
  })

  it('splits on CJK terminators', () => {
    expect(firstSentence('今天很开心。明天继续。')).toBe('今天很开心')
  })

  it('splits on a line break', () => {
    expect(firstSentence('Title line\nbody line')).toBe('Title line')
  })

  it('returns the whole string when there is no terminator', () => {
    expect(firstSentence('no terminator here')).toBe('no terminator here')
  })
})

describe('sanitizeTopic', () => {
  it('strips punctuation, spaces, and leading hashes', () => {
    expect(sanitizeTopic('##city walk!')).toBe('citywalk')
  })

  it('keeps CJK and digits', () => {
    expect(sanitizeTopic('2024旅行')).toBe('2024旅行')
  })
})

describe('collapseBlankLines', () => {
  it('collapses runs of blank lines and trims', () => {
    expect(collapseBlankLines('a\n\n\n\nb\n\n')).toBe('a\n\nb')
  })
})
