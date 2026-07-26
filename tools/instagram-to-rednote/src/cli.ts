#!/usr/bin/env -S node --experimental-strip-types
import { parseArgs } from 'node:util'
import { readInstagramExport } from './sources/instagram-export.ts'
import { readInstagramGraph } from './sources/instagram-graph.ts'
import { DryRunTarget } from './targets/dry-run.ts'
import { XhsWebTarget } from './targets/xhs-web.ts'
import { StateStore } from './state.ts'
import { run, selectPosts } from './pipeline.ts'
import { extractZip } from './util/zip.ts'
import { log, setLogLevel } from './util/log.ts'
import {
  DEFAULT_WORK_DIR,
  absolutise,
  baseLimits,
  loadDotEnv,
  loadSelectorOverrides,
  parseDate,
  paths,
} from './config.ts'
import type { Config } from './config.ts'
import type { LogLevel } from './util/log.ts'
import type { CarouselStrategy } from './transform.ts'
import type { PublishTarget } from './types.ts'

const USAGE = `
ig2xhs — mirror your own Instagram posts to RedNote / Xiaohongshu

Usage
  ig2xhs <command> [options]

Commands
  unpack --zip <file>        Extract a Meta data export ZIP into the work dir
  fetch                      List the posts the configured source can see
  plan                       Build every note and write it to <work>/drafts (no upload)
  login                      Open a browser to log in to Xiaohongshu once (QR scan)
  doctor                     Check the saved session and report selector health
  publish                    Mirror posts to Xiaohongshu
  status                     Show what has been published, skipped, or failed
  retry                      Reset failed posts back to pending

Source (pick one)
  --export <dir>             Unpacked Meta data export root (works for any account)
  --token <token>            Instagram Graph API access token (Business/Creator)
      IG_ACCESS_TOKEN / IG_USER_ID are read from the environment or .env

Publishing
  --draft                    Save each note to Xiaohongshu drafts (recommended first)
  --dry-run                  Write notes to disk only; never open a browser
  --headful                  Show the browser window
  --delay <seconds>          Base wait between posts (default 120)
  --jitter <seconds>         Random extra wait, 0..n (default 60)
  --max-per-run <n>          Stop after n successful publishes
  --selectors <file>         JSON selector overrides for the creator studio
  --cookies <file>           Import cookies JSON into the browser profile (login)

Selection
  --since <date>             Only posts on or after this date (YYYY-MM-DD)
  --until <date>             Only posts on or before this date
  --limit <n>                Cap how many posts this run considers
  --newest-first             Process newest first (default is oldest first)
  --only <ids>               Comma-separated source ids to process

Transform
  --translate                Localise captions to Chinese (needs ANTHROPIC_API_KEY)
  --keep-original            With --translate, keep the original caption too
  --carousel <strategy>      images-first | video-first | skip (default images-first)
  --mentions <mode>          strip-marker | remove | keep (default strip-marker)
  --footer <text>            Text appended to every note body
  --topics <tags>            Comma-separated topics added to every note
  --title-max <n>            Override the title character limit
  --body-max <n>             Override the body character limit

General
  --work-dir <dir>           State, cache, drafts, browser profile (default ${DEFAULT_WORK_DIR})
  --log-level <level>        debug | info | warn | error | silent
  -h, --help                 Show this help

Examples
  ig2xhs unpack --zip ~/Downloads/instagram-export.zip
  ig2xhs plan --export .ig2xhs/unpacked-export
  ig2xhs login --headful
  ig2xhs publish --export .ig2xhs/unpacked-export --draft --limit 5
  ig2xhs publish --export .ig2xhs/unpacked-export --delay 180
`

const options = {
  export: { type: 'string' },
  token: { type: 'string' },
  zip: { type: 'string' },
  draft: { type: 'boolean' },
  'dry-run': { type: 'boolean' },
  headful: { type: 'boolean' },
  delay: { type: 'string' },
  jitter: { type: 'string' },
  'max-per-run': { type: 'string' },
  selectors: { type: 'string' },
  cookies: { type: 'string' },
  since: { type: 'string' },
  until: { type: 'string' },
  limit: { type: 'string' },
  'newest-first': { type: 'boolean' },
  only: { type: 'string' },
  translate: { type: 'boolean' },
  'keep-original': { type: 'boolean' },
  carousel: { type: 'string' },
  mentions: { type: 'string' },
  footer: { type: 'string' },
  topics: { type: 'string' },
  'title-max': { type: 'string' },
  'body-max': { type: 'string' },
  'work-dir': { type: 'string' },
  'log-level': { type: 'string' },
  help: { type: 'boolean', short: 'h' },
} as const

type Flags = Partial<Record<keyof typeof options, string | boolean>>

function str(flags: Flags, key: keyof typeof options): string | undefined {
  const value = flags[key]
  return typeof value === 'string' ? value : undefined
}

function bool(flags: Flags, key: keyof typeof options): boolean {
  return flags[key] === true
}

function int(flags: Flags, key: keyof typeof options): number | undefined {
  const value = str(flags, key)
  if (value === undefined) return undefined
  const parsed = Number.parseInt(value, 10)
  if (!Number.isFinite(parsed))
    throw new Error(`--${key} must be a number, got "${value}"`)
  return parsed
}

function list(flags: Flags, key: keyof typeof options): Array<string> {
  const value = str(flags, key)
  if (!value) return []
  return value
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part !== '')
}

const CAROUSEL_STRATEGIES: ReadonlyArray<CarouselStrategy> = [
  'images-first',
  'video-first',
  'skip',
]
const MENTION_MODES = ['strip-marker', 'remove', 'keep'] as const

/** Build a fully-resolved Config, failing loudly on anything ambiguous. */
async function buildConfig(flags: Flags, command: string): Promise<Config> {
  const workDir = absolutise(str(flags, 'work-dir') ?? DEFAULT_WORK_DIR)

  const exportRoot = str(flags, 'export') ?? process.env.IG_EXPORT_DIR
  const token = str(flags, 'token') ?? process.env.IG_ACCESS_TOKEN
  // Only the commands that actually read Instagram need a source. `unpack`
  // produces one, and the rest work off local state or the browser session.
  const SOURCELESS_COMMANDS = ['unpack', 'login', 'doctor', 'status', 'retry']
  const needsSource = !SOURCELESS_COMMANDS.includes(command)

  let source: Config['source']
  if (exportRoot) {
    source = { kind: 'export', root: absolutise(exportRoot) }
  } else if (token) {
    source = {
      kind: 'graph',
      accessToken: token,
      userId: process.env.IG_USER_ID,
      apiVersion: process.env.IG_API_VERSION,
    }
  } else if (needsSource) {
    throw new Error(
      'no Instagram source configured. Pass --export <unpacked-export-dir> (works for any ' +
        'account) or --token <graph-api-token> (Business/Creator accounts). See --help.',
    )
  } else {
    source = { kind: 'export', root: workDir }
  }

  const mode = bool(flags, 'dry-run')
    ? 'dry-run'
    : bool(flags, 'draft')
      ? 'draft'
      : 'publish'

  const carousel = str(flags, 'carousel') ?? 'images-first'
  if (!CAROUSEL_STRATEGIES.includes(carousel as CarouselStrategy)) {
    throw new Error(
      `--carousel must be one of ${CAROUSEL_STRATEGIES.join(', ')}`,
    )
  }
  const mentions = str(flags, 'mentions') ?? 'strip-marker'
  if (!MENTION_MODES.includes(mentions as (typeof MENTION_MODES)[number])) {
    throw new Error(`--mentions must be one of ${MENTION_MODES.join(', ')}`)
  }

  const limits = baseLimits()
  const titleMax = int(flags, 'title-max')
  if (titleMax !== undefined) limits.titleMaxChars = titleMax
  const bodyMax = int(flags, 'body-max')
  if (bodyMax !== undefined) limits.bodyMaxChars = bodyMax

  const wantsTranslate = bool(flags, 'translate')
  const anthropicKey = process.env.ANTHROPIC_API_KEY
  if (wantsTranslate && !anthropicKey) {
    throw new Error(
      '--translate needs ANTHROPIC_API_KEY in the environment or .env',
    )
  }

  return {
    workDir,
    source,
    publish: {
      mode,
      headless: !bool(flags, 'headful'),
      delaySeconds: int(flags, 'delay') ?? 120,
      jitterSeconds: int(flags, 'jitter') ?? 60,
      maxPerRun: int(flags, 'max-per-run'),
      timeoutMs: 30_000,
      selectorOverrides: await loadSelectorOverrides(
        str(flags, 'selectors')
          ? absolutise(str(flags, 'selectors') as string)
          : undefined,
      ),
    },
    transform: {
      carouselStrategy: carousel as CarouselStrategy,
      mentions: mentions as (typeof MENTION_MODES)[number],
      footer: str(flags, 'footer'),
      extraTopics: list(flags, 'topics'),
      limits,
    },
    translate:
      wantsTranslate && anthropicKey
        ? {
            apiKey: anthropicKey,
            model: process.env.ANTHROPIC_MODEL,
            keepOriginal: bool(flags, 'keep-original'),
          }
        : undefined,
    filter: {
      since: parseDate(str(flags, 'since')),
      until: parseDate(str(flags, 'until'), true),
      limit: int(flags, 'limit'),
      newestFirst: bool(flags, 'newest-first'),
      only: list(flags, 'only'),
    },
  }
}

function makeTarget(config: Config): PublishTarget {
  const p = paths(config.workDir)
  if (config.publish.mode === 'dry-run') return new DryRunTarget(p.drafts)
  return new XhsWebTarget({
    profileDir: p.profile,
    mode: config.publish.mode === 'draft' ? 'draft' : 'publish',
    headless: config.publish.headless,
    timeoutMs: config.publish.timeoutMs,
    selectorOverrides: config.publish.selectorOverrides,
    artifactsDir: p.artifacts,
    slowMoMs: config.publish.slowMoMs,
    publishUrl: process.env.XHS_PUBLISH_URL,
    loginUrl: process.env.XHS_LOGIN_URL,
  })
}

async function commandUnpack(flags: Flags, config: Config): Promise<void> {
  const zip = str(flags, 'zip')
  if (!zip) throw new Error('unpack needs --zip <file>')
  const dest = paths(config.workDir).unpacked
  log.info(`unpacking ${zip} -> ${dest}`)
  let lastLogged = 0
  const written = await extractZip(absolutise(zip), dest, {
    onProgress: (done, total) => {
      // One line per 5% rather than per file; exports run to tens of thousands.
      const pct = Math.floor((done / total) * 100)
      if (pct >= lastLogged + 5) {
        lastLogged = pct
        log.info(`  ${pct}% (${done}/${total})`)
      }
    },
  })
  log.out(`Extracted ${written.length} files to ${dest}`)
  log.out(`Next: ig2xhs plan --export ${dest}`)
}

async function commandFetch(config: Config): Promise<void> {
  const posts =
    config.source.kind === 'export'
      ? await readInstagramExport({ root: config.source.root })
      : await readInstagramGraph({
          accessToken: config.source.accessToken,
          userId: config.source.userId,
          apiVersion: config.source.apiVersion,
        })

  const state = new StateStore(paths(config.workDir).state)
  await state.load()
  const { queue, alreadyDone } = selectPosts(posts, config, state)

  log.out(
    `${posts.length} post(s) found; ${alreadyDone} already published; ${queue.length} queued`,
  )
  for (const post of queue) {
    const images = post.media.filter((m) => m.kind === 'image').length
    const videos = post.media.filter((m) => m.kind === 'video').length
    const caption = post.caption.replace(/\s+/g, ' ').slice(0, 70)
    log.out(
      `  ${post.takenAt.slice(0, 10)}  ${post.id}  ${images}i/${videos}v  ${caption}${
        post.caption.length > 70 ? '…' : ''
      }`,
    )
  }
}

async function commandPlan(config: Config): Promise<void> {
  // `plan` is `publish` with the dry-run target: same transform, same ordering,
  // no browser. That shared path is what makes the preview trustworthy.
  const planConfig: Config = {
    ...config,
    publish: { ...config.publish, mode: 'dry-run' },
  }
  const target = new DryRunTarget(paths(config.workDir).drafts)
  const summary = await run(planConfig, target)
  await target.close()
  log.out('')
  log.out(
    `Planned ${summary.skipped} note(s) -> ${paths(config.workDir).drafts}`,
  )
  if (summary.failed > 0)
    log.out(`${summary.failed} post(s) could not be prepared`)
}

async function commandLogin(flags: Flags, config: Config): Promise<void> {
  const p = paths(config.workDir)
  const target = new XhsWebTarget({
    profileDir: p.profile,
    mode: 'draft',
    headless: false,
    selectorOverrides: config.publish.selectorOverrides,
    artifactsDir: p.artifacts,
    publishUrl: process.env.XHS_PUBLISH_URL,
    loginUrl: process.env.XHS_LOGIN_URL,
  })
  try {
    const cookies = str(flags, 'cookies')
    if (cookies) {
      await target.importCookies(absolutise(cookies))
      const ok = await target.isLoggedIn()
      log.out(
        ok
          ? 'Session is valid.'
          : 'Cookies imported but the session is not valid.',
      )
      return
    }
    const ok = await target.interactiveLogin()
    if (!ok) process.exitCode = 1
  } finally {
    await target.close()
  }
}

async function commandDoctor(config: Config): Promise<void> {
  const p = paths(config.workDir)
  log.out(`work dir:       ${p.root}`)
  log.out(`state file:     ${p.state}`)
  log.out(`browser profile:${p.profile}`)

  const target = new XhsWebTarget({
    profileDir: p.profile,
    mode: 'draft',
    headless: config.publish.headless,
    selectorOverrides: config.publish.selectorOverrides,
    artifactsDir: p.artifacts,
    publishUrl: process.env.XHS_PUBLISH_URL,
    loginUrl: process.env.XHS_LOGIN_URL,
  })
  try {
    const loggedIn = await target.isLoggedIn()
    log.out(
      `xiaohongshu:    ${loggedIn ? 'logged in' : 'NOT logged in — run `ig2xhs login`'}`,
    )
    if (!loggedIn) process.exitCode = 1
  } catch (error) {
    log.out(
      `xiaohongshu:    could not open the browser (${
        error instanceof Error ? error.message : String(error)
      })`,
    )
    log.out(
      '                install browsers with: npx playwright install chromium',
    )
    process.exitCode = 1
  } finally {
    await target.close()
  }
}

async function commandPublish(config: Config): Promise<void> {
  if (config.publish.mode === 'publish') {
    log.warn(
      'Publishing live. Use --draft first if you want to review inside Xiaohongshu.',
    )
  }
  const target = makeTarget(config)
  try {
    const summary = await run(config, target)
    log.out('')
    log.out(
      `published ${summary.published}, prepared ${summary.skipped}, failed ${summary.failed}, ` +
        `already done ${summary.alreadyDone}`,
    )
    if (summary.failed > 0) process.exitCode = 1
  } finally {
    await target.close()
  }
}

async function commandStatus(config: Config): Promise<void> {
  const state = new StateStore(paths(config.workDir).state)
  await state.load()
  const counts = state.countByStatus()
  log.out(
    `published ${counts.published}, pending ${counts.pending}, ` +
      `skipped ${counts.skipped}, failed ${counts.failed}`,
  )
  for (const [id, record] of state.entries()) {
    if (record.status === 'published') continue
    log.out(
      `  ${record.status.padEnd(9)} ${id}  ${record.title ?? ''}${
        record.error ? `  — ${record.error}` : ''
      }`,
    )
  }
}

async function commandRetry(config: Config): Promise<void> {
  const state = new StateStore(paths(config.workDir).state)
  await state.load()
  let reset = 0
  for (const [id, record] of state.entries()) {
    if (record.status !== 'failed') continue
    await state.record(id, {
      status: 'pending',
      title: record.title,
      attempts: record.attempts,
    })
    reset++
  }
  log.out(`reset ${reset} failed post(s) to pending`)
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2)
  const command = argv[0] && !argv[0].startsWith('-') ? argv[0] : undefined

  let flags: Flags
  let positionals: Array<string>
  try {
    const parsed = parseArgs({
      args: command ? argv.slice(1) : argv,
      options,
      allowPositionals: true,
    })
    flags = parsed.values as Flags
    positionals = parsed.positionals
  } catch (error) {
    log.error(error instanceof Error ? error.message : String(error))
    log.out(USAGE)
    process.exitCode = 1
    return
  }

  if (bool(flags, 'help') || command === undefined || command === 'help') {
    log.out(USAGE.trim())
    return
  }
  if (positionals.length > 0) {
    log.error(`unexpected argument: ${positionals[0]}`)
    process.exitCode = 1
    return
  }

  const level = str(flags, 'log-level')
  if (level) setLogLevel(level as LogLevel)

  await loadDotEnv(absolutise('.env'))

  const config = await buildConfig(flags, command)

  switch (command) {
    case 'unpack':
      return commandUnpack(flags, config)
    case 'fetch':
      return commandFetch(config)
    case 'plan':
      return commandPlan(config)
    case 'login':
      return commandLogin(flags, config)
    case 'doctor':
      return commandDoctor(config)
    case 'publish':
      return commandPublish(config)
    case 'status':
      return commandStatus(config)
    case 'retry':
      return commandRetry(config)
    default:
      log.error(`unknown command: ${command}`)
      log.out(USAGE.trim())
      process.exitCode = 1
      return
  }
}

main().catch((error: unknown) => {
  log.error(error instanceof Error ? error.message : String(error))
  if (process.env.IG2XHS_DEBUG && error instanceof Error)
    log.error(error.stack ?? '')
  process.exitCode = 1
})
