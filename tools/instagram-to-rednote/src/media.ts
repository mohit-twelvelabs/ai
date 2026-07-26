import { createHash } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { copyFile, mkdir, rename, stat } from 'node:fs/promises'
import { extname, join } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { log } from './util/log.ts'
import type { XhsLimits } from './limits.ts'
import type { SourceMedia } from './types.ts'

/**
 * Gets media onto local disk in a shape Xiaohongshu's uploader accepts.
 *
 * Two problems to solve. First, Graph API media URLs expire, so anything remote
 * is downloaded into the working directory and cached by content hash. Second,
 * Instagram happily stores formats Xiaohongshu rejects — most commonly HEIC from
 * iPhone uploads — so those get converted.
 */

export interface MediaContext {
  /** Directory to cache downloads and conversions under. */
  cacheDir: string
  limits: XhsLimits
  fetchImpl?: typeof fetch
}

export interface PreparedMedia {
  path: string
  kind: SourceMedia['kind']
  bytes: number
  /** Set when the file was converted or rejected, for surfacing to the user. */
  note?: string
}

function extensionForContentType(contentType: string | null): string {
  if (!contentType) return ''
  const type = contentType.split(';')[0]?.trim().toLowerCase() ?? ''
  const map: Record<string, string> = {
    'image/jpeg': '.jpg',
    'image/png': '.png',
    'image/webp': '.webp',
    'image/heic': '.heic',
    'video/mp4': '.mp4',
    'video/quicktime': '.mov',
  }
  return map[type] ?? ''
}

/** Cache key: the URL, so a re-run reuses the file instead of re-downloading. */
function cacheName(url: string, extension: string): string {
  return `${createHash('sha1').update(url).digest('hex').slice(0, 20)}${extension}`
}

async function exists(path: string): Promise<number | undefined> {
  try {
    const info = await stat(path)
    return info.isFile() ? info.size : undefined
  } catch {
    return undefined
  }
}

/** Download with retries; returns the local path. Idempotent across runs. */
export async function downloadMedia(
  url: string,
  destDir: string,
  fetchImpl: typeof fetch = fetch,
  attempts = 4,
): Promise<string> {
  await mkdir(destDir, { recursive: true })

  const urlExtension = extname(new URL(url).pathname).toLowerCase()
  // Probe the cache with the URL-derived extension before spending a request.
  if (urlExtension) {
    const guess = join(destDir, cacheName(url, urlExtension))
    if (await exists(guess)) {
      log.debug(`media: cache hit ${guess}`)
      return guess
    }
  }

  let lastError: unknown
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const response = await fetchImpl(url)
      if (!response.ok || !response.body) {
        throw new Error(`download failed with status ${response.status}`)
      }
      const extension =
        urlExtension ||
        extensionForContentType(response.headers.get('content-type')) ||
        '.bin'
      const target = join(destDir, cacheName(url, extension))
      const partial = `${target}.part`
      await pipeline(
        Readable.fromWeb(response.body),
        createWriteStream(partial),
      )
      // Rename last so an interrupted download is never mistaken for a cache hit.
      await rename(partial, target)
      return target
    } catch (error) {
      lastError = error
      if (attempt === attempts) break
      const delay = 500 * 2 ** (attempt - 1)
      log.warn(
        `media: download failed (attempt ${attempt}/${attempts}), retrying in ${delay}ms`,
      )
      await new Promise((r) => setTimeout(r, delay))
    }
  }
  throw new Error(
    `could not download ${url}: ${lastError instanceof Error ? lastError.message : String(lastError)}`,
  )
}

/** Lazily resolve sharp; it is optional so the tool installs without native deps. */
async function loadSharp(): Promise<
  | ((input: string) => {
      rotate: () => {
        jpeg: (options: { quality: number; mozjpeg: boolean }) => {
          toFile: (path: string) => Promise<unknown>
        }
      }
    })
  | undefined
> {
  try {
    const mod = await import('sharp')
    return (mod.default ?? mod) as never
  } catch {
    return undefined
  }
}

/**
 * Convert an image Xiaohongshu will not accept into a JPEG it will.
 *
 * Returns undefined when conversion is impossible (sharp not installed), so the
 * caller can drop the file with a clear warning rather than uploading something
 * the browser will silently reject.
 */
export async function convertImage(
  source: string,
  destDir: string,
): Promise<string | undefined> {
  const sharp = await loadSharp()
  if (!sharp) return undefined
  await mkdir(destDir, { recursive: true })
  const target = join(
    destDir,
    `${createHash('sha1').update(source).digest('hex').slice(0, 20)}.jpg`,
  )
  if (await exists(target)) return target
  try {
    // `rotate()` with no argument applies the EXIF orientation, which Xiaohongshu
    // ignores — without it, iPhone portrait shots upload sideways.
    await sharp(source)
      .rotate()
      .jpeg({ quality: 90, mozjpeg: true })
      .toFile(target)
  } catch (error) {
    // A truncated or corrupt file in the export must cost that one file, not the
    // whole post, so report the failure instead of throwing.
    log.warn(
      `media: could not convert ${source}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    )
    return undefined
  }
  return target
}

/**
 * Resolve one source media entry to an upload-ready local file.
 *
 * Returns undefined when the file cannot be made acceptable; the reason is
 * logged and surfaced as a draft warning by the caller.
 */
export async function prepareMedia(
  media: SourceMedia,
  context: MediaContext,
): Promise<PreparedMedia | undefined> {
  const downloadDir = join(context.cacheDir, 'downloads')
  const convertDir = join(context.cacheDir, 'converted')

  let path: string
  if (media.path) {
    path = media.path
  } else if (media.url) {
    path = await downloadMedia(media.url, downloadDir, context.fetchImpl)
  } else {
    return undefined
  }

  let bytes = (await exists(path)) ?? 0
  if (bytes === 0) return undefined

  let note: string | undefined
  const extension = extname(path).toLowerCase()
  const allowed =
    media.kind === 'image'
      ? context.limits.imageExtensions
      : context.limits.videoExtensions

  if (!allowed.includes(extension)) {
    if (media.kind === 'video') {
      return {
        path,
        kind: media.kind,
        bytes,
        note: `unsupported video format ${extension} — convert to .mp4 before publishing`,
      }
    }
    const converted = await convertImage(path, convertDir)
    if (!converted) {
      // Two different failures land here, and they need different fixes.
      log.warn(
        (await loadSharp())
          ? `media: could not convert ${extension} file ${path}; skipping it`
          : `media: ${extension} is not accepted by Xiaohongshu and sharp is not installed; ` +
              `run \`pnpm add sharp\` to enable automatic conversion`,
      )
      return undefined
    }
    note = `converted ${extension} to .jpg`
    path = converted
    bytes = (await exists(path)) ?? bytes
  }

  const maxBytes =
    media.kind === 'image'
      ? context.limits.imageMaxBytes
      : context.limits.videoMaxBytes
  if (bytes > maxBytes) {
    if (media.kind === 'image') {
      const converted = await convertImage(path, convertDir)
      const convertedBytes = converted
        ? ((await exists(converted)) ?? bytes)
        : bytes
      if (converted && convertedBytes <= maxBytes) {
        return {
          path: converted,
          kind: media.kind,
          bytes: convertedBytes,
          note: `re-encoded to fit the ${formatBytes(maxBytes)} image limit`,
        }
      }
    }
    return {
      path,
      kind: media.kind,
      bytes,
      note: `exceeds the ${formatBytes(maxBytes)} limit (${formatBytes(bytes)})`,
    }
  }

  return { path, kind: media.kind, bytes, note }
}

export function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / 1024 ** 3).toFixed(1)}GB`
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 ** 2).toFixed(1)}MB`
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(0)}KB`
  return `${bytes}B`
}

/** Copy a prepared file next to a draft, used by `plan --materialise`. */
export async function stageFile(
  source: string,
  destDir: string,
): Promise<string> {
  await mkdir(destDir, { recursive: true })
  const target = join(destDir, source.split('/').pop() ?? 'media')
  await copyFile(source, target)
  return target
}
