import { log } from '../util/log.ts'
import type { MediaKind, SourceMedia, SourcePost } from '../types.ts'

/**
 * Reads posts through the Instagram Graph API.
 *
 * Needs a Business or Creator account and a long-lived access token with
 * `instagram_business_basic` (Instagram Login) or `instagram_graph_user_media`
 * (Facebook Login). Media URLs it returns are short-lived CDN links, so the
 * pipeline downloads them immediately rather than storing them.
 *
 * Prefer the data-export source when you want the full back catalogue: this API
 * only returns what is currently live on the account.
 */

const DEFAULT_API_VERSION = 'v23.0'
const FIELDS = [
  'id',
  'caption',
  'media_type',
  'media_url',
  'thumbnail_url',
  'permalink',
  'timestamp',
  'children{id,media_type,media_url,thumbnail_url}',
].join(',')

export interface GraphSourceOptions {
  accessToken: string
  /** Defaults to `me`, which resolves to the token's own account. */
  userId?: string
  apiVersion?: string
  /** Page size; the API caps this well below its documented maximum in practice. */
  pageSize?: number
  /** Stop paging once this many posts have been collected. */
  maxPosts?: number
  fetchImpl?: typeof fetch
}

interface GraphMediaNode {
  id?: unknown
  caption?: unknown
  media_type?: unknown
  media_url?: unknown
  thumbnail_url?: unknown
  permalink?: unknown
  timestamp?: unknown
  children?: { data?: unknown }
}

interface GraphPage {
  data?: unknown
  paging?: { next?: unknown }
  error?: { message?: unknown; type?: unknown; code?: unknown }
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

function mediaKind(mediaType: string | undefined): MediaKind | undefined {
  if (mediaType === 'IMAGE') return 'image'
  if (mediaType === 'VIDEO') return 'video'
  return undefined
}

/** Retry only what is worth retrying: network faults, 429, and 5xx. */
async function fetchJsonWithRetry(
  url: string,
  fetchImpl: typeof fetch,
  attempts = 4,
): Promise<GraphPage> {
  let lastError: unknown
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const response = await fetchImpl(url)
      if (response.status === 429 || response.status >= 500) {
        throw new Error(`Instagram API responded ${response.status}`)
      }
      const body: unknown = await response.json()
      const page = (body ?? {}) as GraphPage
      if (page.error) {
        const message =
          asString(page.error.message) ?? 'unknown Graph API error'
        // Auth and permission errors will not fix themselves; fail immediately.
        throw Object.assign(new Error(`Instagram API error: ${message}`), {
          fatal: true,
        })
      }
      if (!response.ok) {
        throw new Error(`Instagram API responded ${response.status}`)
      }
      return page
    } catch (error) {
      if (typeof error === 'object' && error !== null && 'fatal' in error)
        throw error
      lastError = error
      if (attempt === attempts) break
      const delay = 500 * 2 ** (attempt - 1)
      log.warn(
        `instagram: request failed (attempt ${attempt}/${attempts}), retrying in ${delay}ms`,
      )
      await new Promise((r) => setTimeout(r, delay))
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError))
}

/** Flatten one media node — including carousel children — into a SourcePost. */
export function normaliseGraphNode(
  node: GraphMediaNode,
): SourcePost | undefined {
  const id = asString(node.id)
  const timestamp = asString(node.timestamp)
  if (!id) return undefined

  const media: Array<SourceMedia> = []
  const children = Array.isArray(node.children?.data) ? node.children.data : []

  if (children.length > 0) {
    for (const child of children) {
      if (typeof child !== 'object' || child === null) continue
      const childNode = child as GraphMediaNode
      const kind = mediaKind(asString(childNode.media_type))
      const url = asString(childNode.media_url)
      if (!kind || !url) continue
      media.push({ kind, url })
    }
  } else {
    const kind = mediaKind(asString(node.media_type))
    const url = asString(node.media_url)
    if (kind && url) media.push({ kind, url })
  }

  if (media.length === 0) return undefined

  return {
    id: `ig:${id}`,
    caption: asString(node.caption) ?? '',
    takenAt: timestamp
      ? new Date(timestamp).toISOString()
      : new Date(0).toISOString(),
    permalink: asString(node.permalink),
    media,
  }
}

/** Page through the account's media, returning posts oldest first. */
export async function readInstagramGraph(
  options: GraphSourceOptions,
): Promise<Array<SourcePost>> {
  const fetchImpl = options.fetchImpl ?? fetch
  const version = options.apiVersion ?? DEFAULT_API_VERSION
  const userId = options.userId ?? 'me'
  const limit = options.pageSize ?? 50

  const params = new URLSearchParams({
    fields: FIELDS,
    limit: String(limit),
    access_token: options.accessToken,
  })
  let url: string | undefined =
    `https://graph.instagram.com/${version}/${userId}/media?${params}`

  const posts: Array<SourcePost> = []
  let pages = 0

  while (url) {
    const page = await fetchJsonWithRetry(url, fetchImpl)
    pages++
    const data = Array.isArray(page.data) ? page.data : []
    for (const item of data) {
      if (typeof item !== 'object' || item === null) continue
      const post = normaliseGraphNode(item as GraphMediaNode)
      if (post) posts.push(post)
    }
    log.debug(`instagram: page ${pages} -> ${posts.length} posts so far`)

    if (options.maxPosts !== undefined && posts.length >= options.maxPosts)
      break
    const next = asString(page.paging?.next)
    url = next
  }

  posts.sort((a, b) => a.takenAt.localeCompare(b.takenAt))
  return options.maxPosts === undefined
    ? posts
    : posts.slice(0, options.maxPosts)
}
