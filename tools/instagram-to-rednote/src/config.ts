import { readFile } from 'node:fs/promises'
import { isAbsolute, join, resolve } from 'node:path'
import { defaultLimits } from './limits.ts'
import type { XhsLimits } from './limits.ts'
import type { CarouselStrategy } from './transform.ts'
import type { SelectorSet } from './targets/selectors.ts'

/**
 * Resolved configuration for a run. Everything is explicit here so the pipeline
 * never reads `process.env` or invents defaults on the fly.
 */
export interface Config {
  /** Working directory for state, cache, drafts, and the browser profile. */
  workDir: string
  source:
    | { kind: 'export'; root: string }
    | {
        kind: 'graph'
        accessToken: string
        userId?: string
        apiVersion?: string
      }
  publish: {
    mode: 'publish' | 'draft' | 'dry-run'
    headless: boolean
    /** Seconds to wait between two publishes, before jitter. */
    delaySeconds: number
    /** Random extra delay, 0..jitterSeconds, added to each wait. */
    jitterSeconds: number
    /** Stop after this many successful publishes in one run. */
    maxPerRun?: number
    timeoutMs: number
    slowMoMs?: number
    selectorOverrides?: Partial<Record<keyof SelectorSet, Array<string>>>
  }
  transform: {
    carouselStrategy: CarouselStrategy
    mentions: 'strip-marker' | 'remove' | 'keep'
    footer?: string
    extraTopics: Array<string>
    limits: XhsLimits
  }
  translate?: { apiKey: string; model?: string; keepOriginal: boolean }
  filter: {
    /** Only posts on or after this ISO date. */
    since?: string
    /** Only posts on or before this ISO date. */
    until?: string
    /** Cap the number of posts considered, after date filtering. */
    limit?: number
    /** Newest first instead of the default oldest first. */
    newestFirst: boolean
    /** Publish these source ids only. */
    only: Array<string>
  }
}

export const DEFAULT_WORK_DIR = '.ig2xhs'

export function paths(workDir: string) {
  const root = resolve(workDir)
  return {
    root,
    state: join(root, 'state.json'),
    cache: join(root, 'cache'),
    drafts: join(root, 'drafts'),
    profile: join(root, 'browser-profile'),
    artifacts: join(root, 'artifacts'),
    unpacked: join(root, 'unpacked-export'),
  }
}

/**
 * Minimal `.env` loader. Node's `--env-file` would do this, but requiring the
 * flag on every invocation is a footgun — a forgotten flag silently means "no
 * token". Existing environment variables always win.
 */
export async function loadDotEnv(path: string): Promise<void> {
  let raw: string
  try {
    raw = await readFile(path, 'utf8')
  } catch {
    return
  }
  for (const line of raw.split('\n')) {
    const trimmed = line.trim()
    if (trimmed === '' || trimmed.startsWith('#')) continue
    const eq = trimmed.indexOf('=')
    if (eq <= 0) continue
    const key = trimmed.slice(0, eq).trim()
    let value = trimmed.slice(eq + 1).trim()
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1)
    }
    if (process.env[key] === undefined) process.env[key] = value
  }
}

export async function loadSelectorOverrides(
  path: string | undefined,
): Promise<Partial<Record<keyof SelectorSet, Array<string>>> | undefined> {
  if (!path) return undefined
  const raw: unknown = JSON.parse(await readFile(path, 'utf8'))
  if (typeof raw !== 'object' || raw === null) {
    throw new Error(`${path} must contain a JSON object of selector arrays`)
  }
  const result: Partial<Record<keyof SelectorSet, Array<string>>> = {}
  for (const [key, value] of Object.entries(raw)) {
    if (Array.isArray(value) && value.every((v) => typeof v === 'string')) {
      result[key as keyof SelectorSet] = value
    }
  }
  return result
}

/** Accepts `2024-01-31` or a full ISO timestamp; returns an ISO string. */
export function parseDate(
  input: string | undefined,
  endOfDay = false,
): string | undefined {
  if (!input) return undefined
  const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(input)
  const iso = dateOnly
    ? `${input}T${endOfDay ? '23:59:59.999' : '00:00:00.000'}Z`
    : input
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) throw new Error(`invalid date: ${input}`)
  return date.toISOString()
}

export function absolutise(path: string, base = process.cwd()): string {
  return isAbsolute(path) ? path : resolve(base, path)
}

export function baseLimits(): XhsLimits {
  return defaultLimits()
}
