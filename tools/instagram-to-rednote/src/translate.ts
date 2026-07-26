import {
  graphemeLength,
  sanitizeTopic,
  truncateGraphemes,
} from './util/text.ts'
import { log } from './util/log.ts'
import type { XhsLimits } from './limits.ts'
import type { DraftCopy } from './transform.ts'
import type { SourcePost } from './types.ts'

/**
 * Optional caption localisation (`--translate`).
 *
 * An English Instagram caption reposted verbatim gets very little reach on
 * Xiaohongshu — the feed is Chinese-language and topic-driven. This rewrites the
 * copy into the platform's register and proposes Chinese topics, while keeping
 * the original text underneath so nothing is lost.
 *
 * Off by default: it changes your words, and that should be a deliberate choice.
 * Requires ANTHROPIC_API_KEY.
 */

const API_URL = 'https://api.anthropic.com/v1/messages'
const DEFAULT_MODEL = 'claude-sonnet-5'

export interface TranslateOptions {
  apiKey: string
  model?: string
  limits: XhsLimits
  /** Keep the original caption below the translation. */
  keepOriginal?: boolean
  fetchImpl?: typeof fetch
}

interface AnthropicResponse {
  content?: Array<{ type?: unknown; text?: unknown }>
  error?: { message?: unknown }
}

function systemPrompt(limits: XhsLimits): string {
  return [
    'You localise social media posts for Xiaohongshu (RedNote), a Chinese lifestyle platform.',
    'Rewrite the given Instagram caption as a Xiaohongshu note in Simplified Chinese.',
    'Match the platform register: warm, first-person, concrete, lightly punctuated with emoji.',
    `The title must be at most ${limits.titleMaxChars} characters and must not end with punctuation.`,
    `The body must be at most ${Math.floor(limits.bodyMaxChars * 0.7)} characters.`,
    `Propose at most ${limits.maxTopics} topic tags, no '#', no spaces inside a tag.`,
    'Preserve the meaning and any factual detail. Do not invent products, places, or claims.',
    'Respond with JSON only, matching: {"title": string, "body": string, "topics": string[]}',
  ].join('\n')
}

/** Extract the JSON object from the model's reply, tolerating fences or prose. */
export function parseTranslation(text: string): DraftCopy | undefined {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(text)
  const candidate = fenced?.[1] ?? text
  const start = candidate.indexOf('{')
  const end = candidate.lastIndexOf('}')
  if (start < 0 || end <= start) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(candidate.slice(start, end + 1))
  } catch {
    return undefined
  }
  if (typeof parsed !== 'object' || parsed === null) return undefined
  const object = parsed as { title?: unknown; body?: unknown; topics?: unknown }
  if (typeof object.title !== 'string' || typeof object.body !== 'string')
    return undefined
  const topics = Array.isArray(object.topics)
    ? object.topics.filter((t): t is string => typeof t === 'string')
    : []
  return { title: object.title, body: object.body, topics }
}

/**
 * Build a `rewrite` function for `transformPost`. On any failure it returns the
 * original copy — a translation problem must never block the migration.
 */
export function createTranslator(
  options: TranslateOptions,
): (post: SourcePost, draft: DraftCopy) => Promise<DraftCopy> {
  const fetchImpl = options.fetchImpl ?? fetch
  const model = options.model ?? DEFAULT_MODEL
  const { limits } = options

  return async (post, draft) => {
    if (post.caption.trim() === '') return draft

    try {
      const response = await fetchImpl(API_URL, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-api-key': options.apiKey,
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify({
          model,
          max_tokens: 1500,
          system: systemPrompt(limits),
          messages: [{ role: 'user', content: post.caption }],
        }),
      })

      const body = (await response.json()) as AnthropicResponse
      if (!response.ok || body.error) {
        const message =
          typeof body.error?.message === 'string'
            ? body.error.message
            : `HTTP ${response.status}`
        log.warn(
          `translate: ${post.id} falling back to the original caption (${message})`,
        )
        return draft
      }

      const text = (body.content ?? [])
        .filter((part) => part.type === 'text' && typeof part.text === 'string')
        .map((part) => part.text as string)
        .join('')
      const translated = parseTranslation(text)
      if (!translated) {
        log.warn(
          `translate: ${post.id} produced unparseable output, keeping the original`,
        )
        return draft
      }

      const topics: Array<string> = []
      const seen = new Set<string>()
      for (const topic of [...translated.topics, ...draft.topics]) {
        const clean = sanitizeTopic(topic)
        if (clean === '' || seen.has(clean.toLowerCase())) continue
        seen.add(clean.toLowerCase())
        topics.push(clean)
        if (topics.length >= limits.maxTopics) break
      }

      const title =
        truncateGraphemes(translated.title, limits.titleMaxChars) || draft.title
      const parts = [translated.body]
      if (options.keepOriginal) parts.push('— — —', post.caption.trim())
      const topicLine = topics.map((topic) => `#${topic}`).join(' ')
      if (topicLine !== '') parts.push(topicLine)

      let joined = parts.filter((part) => part !== '').join('\n\n')
      if (graphemeLength(joined) > limits.bodyMaxChars) {
        // Drop the original-caption block first; it is the least valuable part
        // once the localised copy exists.
        const trimmed = [translated.body, topicLine]
          .filter((p) => p !== '')
          .join('\n\n')
        joined = truncateGraphemes(trimmed, limits.bodyMaxChars)
      }

      return { title, body: joined, topics }
    } catch (error) {
      log.warn(
        `translate: ${post.id} failed, keeping the original caption:`,
        error,
      )
      return draft
    }
  }
}
