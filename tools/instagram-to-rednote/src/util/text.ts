/** Text helpers for turning an Instagram caption into Xiaohongshu-shaped copy. */

const segmenter = new Intl.Segmenter('und', { granularity: 'grapheme' })

/** Split into user-perceived characters, so emoji and ZWJ sequences count as one. */
export function graphemes(input: string): Array<string> {
  return Array.from(segmenter.segment(input), (s) => s.segment)
}

/**
 * Length as Xiaohongshu counts it: one per user-perceived character. A flag
 * emoji or a family emoji is 1 here but 4-11 by `String.prototype.length`.
 */
export function graphemeLength(input: string): number {
  let n = 0
  for (const _ of segmenter.segment(input)) n++
  return n
}

/** Latin word characters, used to decide whether a cut lands mid-word. */
const WORD_CHAR = /[\p{Letter}\p{Number}'’-]/u
const LATIN_CHAR = /[A-Za-z0-9'’-]/

/**
 * Truncate to `max` grapheme clusters. When the cut would land inside a run of
 * latin word characters, back up to the previous boundary — but only if that
 * keeps at least 60% of the budget, so a single long word still gets cut rather
 * than collapsing the whole string.
 */
export function truncateGraphemes(input: string, max: number): string {
  if (max <= 0) return ''
  const chars = graphemes(input)
  if (chars.length <= max) return input.trim()

  let cut = max
  const at = chars[cut]
  const before = chars[cut - 1]
  const midLatinWord =
    at !== undefined &&
    before !== undefined &&
    LATIN_CHAR.test(at) &&
    LATIN_CHAR.test(before)

  if (midLatinWord) {
    let back = cut
    while (back > 0) {
      const prev = chars[back - 1]
      if (prev === undefined || !WORD_CHAR.test(prev)) break
      back--
    }
    if (back >= Math.ceil(max * 0.6)) cut = back
  }

  return chars.slice(0, cut).join('').trim()
}

/**
 * Repair the mojibake Meta's data exports produce.
 *
 * "Download your information" writes UTF-8 bytes escaped one-byte-per-\u,
 * so "café" arrives as "cafÃ©" and "小红书" as "å°çº¢ä¹¦". Re-reading the
 * string as latin-1 bytes and decoding as UTF-8 undoes it. Only applied when
 * the string actually contains a valid UTF-8 multi-byte lead/continuation pair,
 * so genuine Latin-1 text ("naïve") is left alone.
 */
export function fixMetaExportMojibake(input: string): string {
  if (!/[Â-ô][-¿]/.test(input)) return input
  try {
    const bytes = Uint8Array.from(input, (ch) => ch.charCodeAt(0) & 0xff)
    const decoded = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    return decoded
  } catch {
    // Not actually double-encoded UTF-8 — keep the original.
    return input
  }
}

/** Hashtag: '#' plus unicode letters/digits/underscore. Excludes '#' alone. */
const HASHTAG = /#([\p{Letter}\p{Number}_]+)/gu
/** A line that is nothing but hashtags and whitespace. */
const HASHTAG_ONLY_LINE = /^\s*(?:#[\p{Letter}\p{Number}_]+\s*)+$/u

export interface CaptionParts {
  /** Caption text with the trailing hashtag block removed and inline '#' stripped. */
  text: string
  /** Every hashtag found, in order, deduped case-insensitively, without '#'. */
  tags: Array<string>
}

/**
 * Split a caption into prose and tags.
 *
 * Instagram captions put hashtags in two places: a block at the end, and inline
 * as words ("having #fun at the beach"). The trailing block is removed outright
 * — those tags come back as Xiaohongshu topics. Inline tags keep their word and
 * lose only the '#', because deleting them would leave holes in the sentence.
 */
export function splitCaption(caption: string): CaptionParts {
  const tags: Array<string> = []
  const seen = new Set<string>()
  const push = (tag: string) => {
    const key = tag.toLowerCase()
    if (seen.has(key)) return
    seen.add(key)
    tags.push(tag)
  }

  const lines = caption.replace(/\r\n?/g, '\n').split('\n')

  // Peel hashtag-only lines off the end.
  let end = lines.length
  while (end > 0) {
    const line = lines[end - 1]
    if (line === undefined) break
    if (line.trim() === '') {
      end--
      continue
    }
    if (!HASHTAG_ONLY_LINE.test(line)) break
    for (const m of line.matchAll(HASHTAG)) if (m[1]) push(m[1])
    end--
  }

  const kept = lines.slice(0, end).join('\n')

  // Inline tags: record them, then drop the marker but keep the word.
  const text = kept.replace(HASHTAG, (_full, tag: string) => {
    push(tag)
    return tag
  })

  return { text: collapseBlankLines(text), tags }
}

/**
 * Instagram @mentions do not resolve on Xiaohongshu — an unresolved '@' either
 * renders as literal noise or opens a mention picker in the editor. Default is
 * to keep the name and drop the marker.
 */
export function rewriteMentions(
  input: string,
  mode: 'strip-marker' | 'remove' | 'keep',
): string {
  if (mode === 'keep') return input
  const MENTION = /@([A-Za-z0-9._]{1,30})/g
  if (mode === 'remove') return collapseBlankLines(input.replace(MENTION, ''))
  return input.replace(MENTION, (_full, handle: string) => handle)
}

/** Never more than one blank line in a row, and no leading/trailing blank space. */
export function collapseBlankLines(input: string): string {
  return input
    .replace(/[ \t]+$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/**
 * First sentence of a caption, used to derive a title. Recognises both western
 * and CJK terminators, and treats a line break as a sentence end.
 */
export function firstSentence(input: string): string {
  const text = input.trim()
  if (text === '') return ''
  const match = /^[\s\S]*?(?:[.!?。！？…]+|\n)/.exec(text)
  const raw = match ? match[0] : text
  return raw.replace(/[\s.!?。！？…]+$/u, '').trim()
}

/**
 * Xiaohongshu topics cannot contain whitespace or punctuation. Instagram tags
 * already satisfy that, but tags coming from a translator may not.
 */
export function sanitizeTopic(tag: string): string {
  return tag
    .replace(/^#+/, '')
    .replace(/[^\p{Letter}\p{Number}_]/gu, '')
    .slice(0, 30)
}
