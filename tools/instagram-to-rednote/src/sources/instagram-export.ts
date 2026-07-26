import { createHash } from 'node:crypto'
import { readFile, readdir, stat } from 'node:fs/promises'
import { extname, isAbsolute, join, resolve } from 'node:path'
import { fixMetaExportMojibake } from '../util/text.ts'
import { log } from '../util/log.ts'
import type { MediaKind, SourceMedia, SourcePost } from '../types.ts'

/**
 * Reads posts out of an unpacked Meta "Download your information" export.
 *
 * This is the source that works for every account, including personal ones with
 * no API access, and it is the only source that returns posts older than the
 * Graph API's window. Media is already local, so nothing is downloaded.
 *
 * Export layouts differ by year and by whether you asked for JSON or HTML; the
 * scan below covers all the JSON layouts Meta has shipped by looking for
 * `posts_<n>.json` anywhere under the root rather than hard-coding a path.
 */

const IMAGE_EXTENSIONS = new Set([
  '.jpg',
  '.jpeg',
  '.png',
  '.webp',
  '.heic',
  '.heif',
  '.gif',
])
const VIDEO_EXTENSIONS = new Set(['.mp4', '.mov', '.m4v', '.webm'])

/** `posts_1.json`, `posts_2.json`, ... Excludes stories/reels/archive indexes. */
const POSTS_FILE = /^posts_\d+\.json$/i

/** Directories that are large and never contain the posts index. */
const SKIP_DIRECTORIES = new Set(['node_modules', '.git'])

async function findPostFiles(root: string): Promise<Array<string>> {
  const found: Array<string> = []
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth > 6) return
    let items
    try {
      items = await readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const item of items) {
      if (item.isDirectory()) {
        if (SKIP_DIRECTORIES.has(item.name)) continue
        await walk(join(dir, item.name), depth + 1)
      } else if (POSTS_FILE.test(item.name)) {
        found.push(join(dir, item.name))
      }
    }
  }
  await walk(root, 0)
  // posts_2.json holds older posts than posts_1.json; sort numerically so the
  // final ordering by timestamp has a stable tiebreak.
  return found.sort((a, b) => a.localeCompare(b, 'en', { numeric: true }))
}

interface RawExportMedia {
  uri?: unknown
  title?: unknown
  creation_timestamp?: unknown
}

interface RawExportPost {
  media?: unknown
  title?: unknown
  creation_timestamp?: unknown
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function classify(uri: string): MediaKind | undefined {
  const ext = extname(uri).toLowerCase()
  if (IMAGE_EXTENSIONS.has(ext)) return 'image'
  if (VIDEO_EXTENSIONS.has(ext)) return 'video'
  return undefined
}

/**
 * Stable id for a post that has no Instagram id in the export. Derived from the
 * first media path plus the timestamp, both immutable, so re-running against a
 * freshly downloaded export produces the same ids and nothing is re-published.
 */
export function exportPostId(firstUri: string, timestamp: number): string {
  return `ig-export:${createHash('sha1')
    .update(`${firstUri}|${timestamp}`)
    .digest('hex')
    .slice(0, 16)}`
}

/**
 * Resolve a media `uri` from the export to an absolute path.
 *
 * Entries are normally relative to the export root ("media/posts/2024/x.jpg"),
 * but some exports write them relative to the folder holding the JSON, so both
 * are tried before giving up.
 */
async function resolveMediaPath(
  uri: string,
  root: string,
  jsonDir: string,
): Promise<string | undefined> {
  const candidates = isAbsolute(uri)
    ? [uri]
    : [
        join(root, uri),
        join(jsonDir, uri),
        join(root, uri.replace(/^media\//, '')),
      ]
  for (const candidate of candidates) {
    try {
      const info = await stat(candidate)
      if (info.isFile()) return candidate
    } catch {
      continue
    }
  }
  return undefined
}

/**
 * Parse one `posts_<n>.json` payload into normalised posts.
 *
 * Caption placement is the fiddly part: a single-media post carries its caption
 * on `media[0].title`, while a carousel carries it on the post's own `title` and
 * leaves the per-image titles empty. Both are checked, post-level first.
 */
export function parsePostsJson(
  raw: string,
): Array<{ post: Omit<SourcePost, 'media'>; mediaUris: Array<string> }> {
  const parsed: unknown = JSON.parse(raw)
  // Older exports wrap the array; newer ones are a bare array.
  const list: Array<unknown> = Array.isArray(parsed)
    ? parsed
    : Array.isArray((parsed as { posts?: unknown } | null)?.posts)
      ? (parsed as { posts: Array<unknown> }).posts
      : []

  const results: Array<{
    post: Omit<SourcePost, 'media'>
    mediaUris: Array<string>
  }> = []

  for (const item of list) {
    if (typeof item !== 'object' || item === null) continue
    const entry = item as RawExportPost
    const mediaList = Array.isArray(entry.media) ? entry.media : []
    const uris: Array<string> = []
    let mediaCaption: string | undefined
    let earliest: number | undefined

    for (const mediaItem of mediaList) {
      if (typeof mediaItem !== 'object' || mediaItem === null) continue
      const media = mediaItem as RawExportMedia
      const uri = asString(media.uri)
      if (!uri) continue
      uris.push(uri)
      const title = asString(media.title)
      if (mediaCaption === undefined && title !== undefined && title !== '') {
        mediaCaption = title
      }
      const ts = asNumber(media.creation_timestamp)
      if (ts !== undefined && (earliest === undefined || ts < earliest))
        earliest = ts
    }

    if (uris.length === 0) continue

    const postCaption = asString(entry.title)
    const caption =
      postCaption !== undefined && postCaption !== ''
        ? postCaption
        : (mediaCaption ?? '')
    const timestamp = asNumber(entry.creation_timestamp) ?? earliest ?? 0
    const firstUri = uris[0]
    if (firstUri === undefined) continue

    results.push({
      post: {
        id: exportPostId(firstUri, timestamp),
        caption: fixMetaExportMojibake(caption),
        takenAt: new Date(timestamp * 1000).toISOString(),
      },
      mediaUris: uris,
    })
  }

  return results
}

export interface ExportSourceOptions {
  /** Path to the unpacked export root (the folder containing `your_instagram_activity`). */
  root: string
}

/** Read every post from an unpacked export, oldest first. */
export async function readInstagramExport(
  options: ExportSourceOptions,
): Promise<Array<SourcePost>> {
  const root = resolve(options.root)
  const files = await findPostFiles(root)
  if (files.length === 0) {
    throw new Error(
      `no posts_<n>.json found under ${root}. Point --export at the unpacked export root ` +
        `(the folder containing your_instagram_activity/ or content/), and make sure you ` +
        `requested the export in JSON format rather than HTML.`,
    )
  }
  log.debug(`export: found ${files.length} posts index file(s)`)

  const posts: Array<SourcePost> = []
  const seen = new Set<string>()

  for (const file of files) {
    const jsonDir = resolve(file, '..')
    const raw = await readFile(file, 'utf8')
    let parsed
    try {
      parsed = parsePostsJson(raw)
    } catch (error) {
      log.warn(`export: skipping unparseable ${file}:`, error)
      continue
    }

    for (const { post, mediaUris } of parsed) {
      if (seen.has(post.id)) continue
      const media: Array<SourceMedia> = []
      for (const uri of mediaUris) {
        const kind = classify(uri)
        if (!kind) {
          log.debug(`export: ignoring unsupported media type ${uri}`)
          continue
        }
        const path = await resolveMediaPath(uri, root, jsonDir)
        if (!path) {
          log.warn(`export: media file missing from export, skipping: ${uri}`)
          continue
        }
        media.push({ kind, path, filename: uri.split('/').pop() })
      }
      if (media.length === 0) {
        log.warn(`export: post ${post.id} has no usable media, skipping`)
        continue
      }
      seen.add(post.id)
      posts.push({ ...post, media })
    }
  }

  posts.sort((a, b) => a.takenAt.localeCompare(b.takenAt))
  return posts
}
