import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import type { PostRecord, PostStatus, StateShape } from './types.ts'

/**
 * Durable record of what has already been mirrored.
 *
 * This is the whole reason `publish` is safe to re-run: a post that reached
 * `published` is never uploaded twice, even if the run is interrupted halfway.
 * Writes are atomic (temp file + rename) so a crash mid-write cannot leave a
 * truncated state file that would make the tool forget — and therefore
 * duplicate — everything.
 */
export class StateStore {
  #path: string
  #state: StateShape = { version: 1, posts: {} }

  constructor(path: string) {
    this.#path = path
  }

  get path(): string {
    return this.#path
  }

  async load(): Promise<void> {
    let raw: string
    try {
      raw = await readFile(this.#path, 'utf8')
    } catch (error) {
      if (isNotFound(error)) return
      throw error
    }
    this.#state = parseState(raw)
  }

  get(id: string): PostRecord | undefined {
    return this.#state.posts[id]
  }

  /** True when the post reached a terminal success and must not be re-uploaded. */
  isPublished(id: string): boolean {
    return this.#state.posts[id]?.status === 'published'
  }

  entries(): Array<[string, PostRecord]> {
    return Object.entries(this.#state.posts)
  }

  countByStatus(): Record<PostStatus, number> {
    const counts: Record<PostStatus, number> = {
      pending: 0,
      published: 0,
      failed: 0,
      skipped: 0,
    }
    for (const record of Object.values(this.#state.posts))
      counts[record.status]++
    return counts
  }

  async record(
    id: string,
    patch: Omit<PostRecord, 'updatedAt' | 'attempts'> & { attempts?: number },
  ): Promise<void> {
    const previous = this.#state.posts[id]
    this.#state.posts[id] = {
      ...patch,
      attempts: patch.attempts ?? (previous?.attempts ?? 0) + 1,
      updatedAt: new Date().toISOString(),
    }
    await this.save()
  }

  async save(): Promise<void> {
    await mkdir(dirname(this.#path), { recursive: true })
    const tmp = `${this.#path}.${process.pid}.tmp`
    await writeFile(tmp, `${JSON.stringify(this.#state, null, 2)}\n`, 'utf8')
    await rename(tmp, this.#path)
  }
}

function isNotFound(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === 'ENOENT'
  )
}

const STATUSES: ReadonlyArray<PostStatus> = [
  'pending',
  'published',
  'failed',
  'skipped',
]

/**
 * Parse defensively. A hand-edited or partially-written state file must not
 * crash the run, but it also must not silently drop `published` markers, so
 * anything unparseable throws rather than resetting to empty.
 */
export function parseState(raw: string): StateShape {
  const parsed: unknown = JSON.parse(raw)
  // An array is `typeof 'object'` but can never be a valid state file — it most
  // likely means something else was passed by mistake. Treating it as empty
  // would re-publish the entire back catalogue, so refuse it.
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('state file is not a state object')
  }
  const posts: Record<string, PostRecord> = {}
  const rawPosts = (parsed as { posts?: unknown }).posts
  if (typeof rawPosts === 'object' && rawPosts !== null) {
    for (const [id, value] of Object.entries(rawPosts)) {
      if (typeof value !== 'object' || value === null) continue
      const candidate = value as Partial<PostRecord>
      const status = STATUSES.includes(candidate.status as PostStatus)
        ? (candidate.status as PostStatus)
        : 'pending'
      posts[id] = {
        status,
        noteId:
          typeof candidate.noteId === 'string' ? candidate.noteId : undefined,
        updatedAt:
          typeof candidate.updatedAt === 'string'
            ? candidate.updatedAt
            : new Date(0).toISOString(),
        attempts:
          typeof candidate.attempts === 'number' ? candidate.attempts : 0,
        error:
          typeof candidate.error === 'string' ? candidate.error : undefined,
        title:
          typeof candidate.title === 'string' ? candidate.title : undefined,
      }
    }
  }
  return { version: 1, posts }
}
