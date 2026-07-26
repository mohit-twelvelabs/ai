import { prepareMedia } from './media.ts'
import {
  collapseBlankLines,
  firstSentence,
  graphemeLength,
  rewriteMentions,
  sanitizeTopic,
  splitCaption,
  truncateGraphemes,
} from './util/text.ts'
import { log } from './util/log.ts'
import type { MediaContext } from './media.ts'
import type { XhsLimits } from './limits.ts'
import type { SourcePost, XhsDraft } from './types.ts'

/**
 * Turns an Instagram post into a Xiaohongshu note.
 *
 * Three shape mismatches have to be reconciled:
 *
 * 1. Instagram has one caption; Xiaohongshu has a hard-capped title plus a body.
 *    The title is derived from the caption's opening sentence.
 * 2. Instagram allows mixed image+video carousels; a Xiaohongshu note is either
 *    images or a single video. See `carouselStrategy`.
 * 3. Instagram hashtags are free-form text; Xiaohongshu topics are a capped,
 *    separate concept appended at the end of the body.
 */

export type CarouselStrategy = 'images-first' | 'video-first' | 'skip'

export interface TransformOptions {
  limits: XhsLimits
  media: MediaContext
  /** How to resolve a carousel that mixes images and video. */
  carouselStrategy?: CarouselStrategy
  mentions?: 'strip-marker' | 'remove' | 'keep'
  /** Appended to the body, e.g. "originally posted on Instagram". */
  footer?: string
  /** Extra topics added to every note, e.g. your own brand tag. */
  extraTopics?: Array<string>
  /** Replaces the derived title/body/topics. Used by the optional translator. */
  rewrite?: (post: SourcePost, draft: DraftCopy) => Promise<DraftCopy>
}

export interface DraftCopy {
  title: string
  body: string
  topics: Array<string>
}

/**
 * Build the title and body text, independent of media. Exported so it can be
 * unit-tested and reused by the translator without touching the filesystem.
 */
export function buildCopy(
  caption: string,
  limits: XhsLimits,
  options: Pick<TransformOptions, 'mentions' | 'footer' | 'extraTopics'> = {},
): DraftCopy & { warnings: Array<string> } {
  const warnings: Array<string> = []
  const { text, tags } = splitCaption(caption)
  const prose = collapseBlankLines(
    rewriteMentions(text, options.mentions ?? 'strip-marker'),
  )

  const topics: Array<string> = []
  const seen = new Set<string>()
  for (const tag of [...tags, ...(options.extraTopics ?? [])]) {
    const clean = sanitizeTopic(tag)
    if (clean === '' || seen.has(clean.toLowerCase())) continue
    seen.add(clean.toLowerCase())
    topics.push(clean)
    if (topics.length >= limits.maxTopics) break
  }
  const droppedTopics =
    tags.length + (options.extraTopics?.length ?? 0) - topics.length
  if (droppedTopics > 0) {
    warnings.push(
      `kept ${topics.length} of ${topics.length + droppedTopics} tags (topic limit)`,
    )
  }

  // Title: the opening sentence, falling back to the caption's first line, then
  // to a date-free placeholder so the publish never stalls on an empty field.
  const candidate = firstSentence(prose) || prose.split('\n')[0] || ''
  let title = truncateGraphemes(candidate, limits.titleMaxChars)
  if (title === '') title = 'Instagram repost'
  if (graphemeLength(candidate) > limits.titleMaxChars) {
    warnings.push(`title truncated to ${limits.titleMaxChars} characters`)
  }

  const topicLine = topics.map((topic) => `#${topic}`).join(' ')
  const tail = [options.footer, topicLine]
    .filter((part) => part && part !== '')
    .join('\n\n')
  // Reserve room for the tail so topics survive truncation — they are the part
  // that drives discovery on Xiaohongshu.
  const reserved = tail === '' ? 0 : graphemeLength(tail) + 2
  const bodyBudget = Math.max(0, limits.bodyMaxChars - reserved)

  let bodyText = prose
  if (graphemeLength(prose) > bodyBudget) {
    bodyText = truncateGraphemes(prose, Math.max(0, bodyBudget - 1))
    if (bodyText !== '') bodyText += '…'
    warnings.push(
      `body truncated to fit the ${limits.bodyMaxChars} character limit`,
    )
  }

  const body = collapseBlankLines(
    [bodyText, tail].filter((p) => p !== '').join('\n\n'),
  )
  return { title, body, topics, warnings }
}

/**
 * Choose which media make up the note.
 *
 * A note is images-or-video, never both, so a mixed carousel loses something.
 * `images-first` (the default) keeps the images and drops the clips, which
 * preserves the caption context for a typical photo-dump post.
 */
export function selectMedia(
  post: SourcePost,
  strategy: CarouselStrategy,
):
  | {
      kind: 'image' | 'video'
      media: SourcePost['media']
      warnings: Array<string>
    }
  | undefined {
  const images = post.media.filter((m) => m.kind === 'image')
  const videos = post.media.filter((m) => m.kind === 'video')
  const warnings: Array<string> = []

  if (images.length > 0 && videos.length === 0)
    return { kind: 'image', media: images, warnings }
  if (videos.length > 0 && images.length === 0) {
    if (videos.length > 1) {
      warnings.push(
        `post has ${videos.length} videos; publishing the first one only`,
      )
    }
    return { kind: 'video', media: videos.slice(0, 1), warnings }
  }
  if (images.length === 0 && videos.length === 0) return undefined

  if (strategy === 'skip') return undefined
  if (strategy === 'video-first') {
    warnings.push(
      `mixed carousel: kept the video, dropped ${images.length} image(s)`,
    )
    return { kind: 'video', media: videos.slice(0, 1), warnings }
  }
  warnings.push(
    `mixed carousel: kept ${images.length} image(s), dropped ${videos.length} video(s)`,
  )
  return { kind: 'image', media: images, warnings }
}

/** Full transform: copy plus locally-prepared media. Returns undefined if unpublishable. */
export async function transformPost(
  post: SourcePost,
  options: TransformOptions,
): Promise<XhsDraft | undefined> {
  const { limits } = options
  const selection = selectMedia(
    post,
    options.carouselStrategy ?? 'images-first',
  )
  if (!selection) {
    log.warn(
      `transform: ${post.id} has no media a Xiaohongshu note can carry, skipping`,
    )
    return undefined
  }

  const warnings = [...selection.warnings]
  let copy: DraftCopy
  const built = buildCopy(post.caption, limits, options)
  warnings.push(...built.warnings)
  copy = { title: built.title, body: built.body, topics: built.topics }
  if (options.rewrite) copy = await options.rewrite(post, copy)

  const cap = selection.kind === 'image' ? limits.maxImages : limits.maxVideos
  const chosen = selection.media.slice(0, cap)
  if (selection.media.length > cap) {
    warnings.push(
      `kept the first ${cap} of ${selection.media.length} files (per-note limit)`,
    )
  }

  const mediaPaths: Array<string> = []
  for (const item of chosen) {
    const prepared = await prepareMedia(item, options.media)
    if (!prepared) {
      warnings.push('dropped one file that could not be prepared for upload')
      continue
    }
    if (
      prepared.note?.startsWith('exceeds') ||
      prepared.note?.startsWith('unsupported')
    ) {
      // Uploading these would fail in the browser; drop with a visible reason.
      warnings.push(
        `dropped ${prepared.path.split('/').pop()}: ${prepared.note}`,
      )
      continue
    }
    if (prepared.note) warnings.push(prepared.note)
    mediaPaths.push(prepared.path)
  }

  if (mediaPaths.length === 0) {
    log.warn(
      `transform: ${post.id} lost all media during preparation, skipping`,
    )
    return undefined
  }

  return {
    sourceId: post.id,
    kind: selection.kind,
    title: copy.title,
    body: copy.body,
    topics: copy.topics,
    mediaPaths,
    takenAt: post.takenAt,
    permalink: post.permalink,
    warnings,
  }
}
