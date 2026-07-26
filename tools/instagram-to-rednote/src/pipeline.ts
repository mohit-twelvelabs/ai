import { readInstagramExport } from './sources/instagram-export.ts'
import { readInstagramGraph } from './sources/instagram-graph.ts'
import { transformPost } from './transform.ts'
import { createTranslator } from './translate.ts'
import { StateStore } from './state.ts'
import { paths } from './config.ts'
import { log } from './util/log.ts'
import type { Config } from './config.ts'
import type { PublishTarget, SourcePost, XhsDraft } from './types.ts'

/** Read every post the configured source can see, oldest first. */
export async function readSource(config: Config): Promise<Array<SourcePost>> {
  if (config.source.kind === 'export') {
    return readInstagramExport({ root: config.source.root })
  }
  return readInstagramGraph({
    accessToken: config.source.accessToken,
    userId: config.source.userId,
    apiVersion: config.source.apiVersion,
  })
}

/**
 * Narrow the post list down to what this run should touch.
 *
 * Default order is oldest first, which matters: replaying a back catalogue in
 * chronological order produces a profile that reads naturally, and it means an
 * interrupted run always resumes at the right place.
 */
export function selectPosts(
  posts: Array<SourcePost>,
  config: Config,
  state: StateStore,
): { queue: Array<SourcePost>; alreadyDone: number } {
  const { since, until, limit, newestFirst, only } = config.filter
  let selected = posts

  if (only.length > 0) {
    const wanted = new Set(only)
    // Accept a bare id as well as the source-prefixed form, so users can paste
    // ids straight out of `status` output.
    selected = selected.filter(
      (post) =>
        wanted.has(post.id) || wanted.has(post.id.replace(/^[^:]+:/, '')),
    )
  }
  if (since) selected = selected.filter((post) => post.takenAt >= since)
  if (until) selected = selected.filter((post) => post.takenAt <= until)

  selected = [...selected].sort((a, b) =>
    newestFirst
      ? b.takenAt.localeCompare(a.takenAt)
      : a.takenAt.localeCompare(b.takenAt),
  )

  const before = selected.length
  const queue = selected.filter((post) => !state.isPublished(post.id))
  const alreadyDone = before - queue.length

  return {
    queue: limit === undefined ? queue : queue.slice(0, limit),
    alreadyDone,
  }
}

/** Transform a post into a draft, applying the optional translator. */
export async function draftFor(
  post: SourcePost,
  config: Config,
): Promise<XhsDraft | undefined> {
  const { cache } = paths(config.workDir)
  return transformPost(post, {
    limits: config.transform.limits,
    media: { cacheDir: cache, limits: config.transform.limits },
    carouselStrategy: config.transform.carouselStrategy,
    mentions: config.transform.mentions,
    footer: config.transform.footer,
    extraTopics: config.transform.extraTopics,
    rewrite: config.translate
      ? createTranslator({
          apiKey: config.translate.apiKey,
          model: config.translate.model,
          keepOriginal: config.translate.keepOriginal,
          limits: config.transform.limits,
        })
      : undefined,
  })
}

export interface RunSummary {
  considered: number
  published: number
  skipped: number
  failed: number
  alreadyDone: number
}

function jitteredDelay(config: Config): number {
  const { delaySeconds, jitterSeconds } = config.publish
  return (delaySeconds + Math.random() * jitterSeconds) * 1000
}

/**
 * Mirror the selected posts to the target.
 *
 * Pacing is deliberate and on by default. A burst of uploads from one session is
 * the clearest possible automation signal to Xiaohongshu, and the whole point of
 * this tool is a migration that survives. State is written after every post, so
 * killing the run mid-way costs at most the post in flight.
 */
export async function run(
  config: Config,
  target: PublishTarget,
): Promise<RunSummary> {
  const { state: statePath } = paths(config.workDir)
  const state = new StateStore(statePath)
  await state.load()

  const posts = await readSource(config)
  log.info(`source: ${posts.length} post(s) available`)

  const { queue, alreadyDone } = selectPosts(posts, config, state)
  if (alreadyDone > 0)
    log.info(`skipping ${alreadyDone} post(s) already published`)
  log.info(`queue: ${queue.length} post(s) to process via ${target.name}`)

  const summary: RunSummary = {
    considered: queue.length,
    published: 0,
    skipped: 0,
    failed: 0,
    alreadyDone,
  }

  for (const [index, post] of queue.entries()) {
    const position = `${index + 1}/${queue.length}`
    if (
      config.publish.maxPerRun !== undefined &&
      summary.published >= config.publish.maxPerRun
    ) {
      log.info(`reached --max-per-run=${config.publish.maxPerRun}, stopping`)
      break
    }

    log.info(`[${position}] ${post.id} (${post.takenAt.slice(0, 10)})`)

    let draft: XhsDraft | undefined
    try {
      draft = await draftFor(post, config)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      log.error(`[${position}] transform failed: ${message}`)
      await state.record(post.id, {
        status: 'failed',
        error: `transform: ${message}`,
      })
      summary.failed++
      continue
    }

    if (!draft) {
      await state.record(post.id, {
        status: 'skipped',
        error: 'no publishable media',
      })
      summary.skipped++
      continue
    }
    for (const warning of draft.warnings) log.warn(`[${position}] ${warning}`)

    const result = await target.publish(draft)

    if (!result.ok) {
      log.error(
        `[${position}] publish failed: ${result.error ?? 'unknown error'}`,
      )
      await state.record(post.id, {
        status: 'failed',
        error: result.error,
        title: draft.title,
      })
      summary.failed++
    } else if (result.skipped) {
      // Dry run or draft mode: nothing is live, so this must not be recorded as
      // published or the real run would skip it.
      log.info(`[${position}] prepared (not published): ${draft.title}`)
      await state.record(post.id, { status: 'pending', title: draft.title })
      summary.skipped++
    } else {
      log.info(
        `[${position}] published: ${draft.title}${result.noteId ? ` (${result.noteId})` : ''}`,
      )
      await state.record(post.id, {
        status: 'published',
        noteId: result.noteId,
        title: draft.title,
      })
      summary.published++
    }

    const isLast = index === queue.length - 1
    if (!isLast && config.publish.mode !== 'dry-run') {
      const delay = jitteredDelay(config)
      log.debug(`waiting ${Math.round(delay / 1000)}s before the next post`)
      await new Promise((r) => setTimeout(r, delay))
    }
  }

  return summary
}
