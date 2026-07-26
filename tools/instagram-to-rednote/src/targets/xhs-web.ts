import { readFile } from 'node:fs/promises'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { log } from '../util/log.ts'
import { mergeSelectors } from './selectors.ts'
import type { SelectorSet } from './selectors.ts'
import type { PublishResult, PublishTarget, XhsDraft } from '../types.ts'
import type { BrowserContext, Locator, Page } from 'playwright'

/**
 * Publishes to Xiaohongshu by driving the creator studio in a real browser.
 *
 * Xiaohongshu has no open publishing API for ordinary creators — the documented
 * one on open.xiaohongshu.com is gated behind an approved partner account — so
 * for a personal migration the creator studio is the only route. Notes:
 *
 * - The browser profile is persisted, so you log in once (QR scan) and every
 *   later run reuses that session.
 * - Uploads are paced by the pipeline, not here, and default to a slow cadence.
 * - `mode: 'draft'` stops at "save draft" so you can review everything inside
 *   Xiaohongshu before anything goes public. That is the recommended first run.
 *
 * Automating a creator account is a grey area under Xiaohongshu's terms; this
 * drives your own account at human pace with a real login, but the account risk
 * is yours. Start in draft mode.
 */

const DEFAULT_PUBLISH_URL = 'https://creator.xiaohongshu.com/publish/publish'
const DEFAULT_LOGIN_URL = 'https://creator.xiaohongshu.com/login'

export interface XhsWebOptions {
  /**
   * Composer URL. Overridable so the publish flow can be driven against a local
   * fixture in tests, and so a creator-studio URL change needs no code edit.
   */
  publishUrl?: string
  loginUrl?: string
  /** Directory holding the persistent browser profile (the logged-in session). */
  profileDir: string
  /** 'publish' goes live; 'draft' saves to drafts for manual review. */
  mode: 'publish' | 'draft'
  headless?: boolean
  /** Per-step timeout in ms. Uploads get a larger allowance internally. */
  timeoutMs?: number
  selectorOverrides?: Partial<Record<keyof SelectorSet, Array<string>>>
  /** Directory for failure screenshots. */
  artifactsDir?: string
  /** Slow down Playwright actions, useful when debugging headful. */
  slowMoMs?: number
}

/** Resolve the first candidate selector that is actually visible. */
async function firstVisible(
  page: Page,
  candidates: Array<string>,
  timeoutMs: number,
): Promise<Locator | undefined> {
  const deadline = Date.now() + timeoutMs
  // Poll rather than race: Playwright's locators are lazy, and a first pass
  // often runs before the SPA has painted the step we are waiting on.
  do {
    for (const selector of candidates) {
      const locator = page.locator(selector).first()
      try {
        if (await locator.isVisible()) return locator
      } catch {
        continue
      }
    }
    await page.waitForTimeout(250)
  } while (Date.now() < deadline)
  return undefined
}

/** The file input is deliberately hidden, so visibility is the wrong check. */
async function firstAttached(
  page: Page,
  candidates: Array<string>,
  timeoutMs: number,
): Promise<Locator | undefined> {
  const deadline = Date.now() + timeoutMs
  do {
    for (const selector of candidates) {
      const locator = page.locator(selector).first()
      try {
        if ((await locator.count()) > 0) return locator
      } catch {
        continue
      }
    }
    await page.waitForTimeout(250)
  } while (Date.now() < deadline)
  return undefined
}

/**
 * The draft body carries its topics as a trailing "#a #b" line for previewing.
 * The web editor needs them typed interactively instead, so they can bind to
 * real topics, so peel that line back off before typing the prose.
 */
export function splitBodyAndTopics(draft: XhsDraft): {
  prose: string
  topics: Array<string>
} {
  if (draft.topics.length === 0) return { prose: draft.body, topics: [] }
  const topicLine = draft.topics.map((topic) => `#${topic}`).join(' ')
  if (draft.body.endsWith(topicLine)) {
    return {
      prose: draft.body
        .slice(0, draft.body.length - topicLine.length)
        .trimEnd(),
      topics: draft.topics,
    }
  }
  return { prose: draft.body, topics: draft.topics }
}

export class XhsWebTarget implements PublishTarget {
  readonly name: string
  #options: XhsWebOptions
  #selectors: SelectorSet
  #context: BrowserContext | undefined
  #timeout: number
  #publishUrl: string
  #loginUrl: string

  constructor(options: XhsWebOptions) {
    this.#options = options
    this.#selectors = mergeSelectors(options.selectorOverrides)
    this.#timeout = options.timeoutMs ?? 30_000
    this.#publishUrl = options.publishUrl ?? DEFAULT_PUBLISH_URL
    this.#loginUrl = options.loginUrl ?? DEFAULT_LOGIN_URL
    this.name = `xiaohongshu-web(${options.mode})`
  }

  async #browser(): Promise<BrowserContext> {
    if (this.#context) return this.#context
    // Imported lazily so `plan`/`status`/`fetch` work without Playwright's
    // browsers installed.
    const { chromium } = await import('playwright')
    await mkdir(this.#options.profileDir, { recursive: true })
    this.#context = await chromium.launchPersistentContext(
      this.#options.profileDir,
      {
        headless: this.#options.headless ?? true,
        slowMo: this.#options.slowMoMs,
        viewport: { width: 1440, height: 900 },
        locale: 'zh-CN',
        timezoneId: 'Asia/Shanghai',
        args: ['--disable-blink-features=AutomationControlled'],
      },
    )
    this.#context.setDefaultTimeout(this.#timeout)
    return this.#context
  }

  /** True when the persisted profile still holds a usable session. */
  async isLoggedIn(): Promise<boolean> {
    const context = await this.#browser()
    const page = context.pages()[0] ?? (await context.newPage())
    await page.goto(this.#publishUrl, { waitUntil: 'domcontentloaded' })
    const login = await firstVisible(page, this.#selectors.loginMarkers, 4_000)
    return login === undefined && !page.url().includes('/login')
  }

  /**
   * Open a headful browser and wait for the user to scan the QR code. Returns
   * once the session is established; the profile directory keeps it.
   */
  async interactiveLogin(waitMs = 300_000): Promise<boolean> {
    const { chromium } = await import('playwright')
    await mkdir(this.#options.profileDir, { recursive: true })
    const context = await chromium.launchPersistentContext(
      this.#options.profileDir,
      {
        headless: false,
        viewport: { width: 1280, height: 860 },
        locale: 'zh-CN',
      },
    )
    this.#context = context
    const page = context.pages()[0] ?? (await context.newPage())
    await page.goto(this.#loginUrl, { waitUntil: 'domcontentloaded' })
    log.info('Scan the QR code in the browser window to log in. Waiting…')

    const deadline = Date.now() + waitMs
    while (Date.now() < deadline) {
      await page.waitForTimeout(2_000)
      const marker = await firstVisible(page, this.#selectors.loginMarkers, 500)
      if (marker === undefined && !page.url().includes('/login')) {
        // Confirm by loading the composer, not just by the QR disappearing.
        await page.goto(this.#publishUrl, { waitUntil: 'domcontentloaded' })
        const stillLogin = await firstVisible(
          page,
          this.#selectors.loginMarkers,
          3_000,
        )
        if (stillLogin === undefined) {
          log.info('Logged in — session saved to the browser profile.')
          return true
        }
      }
    }
    log.error('Timed out waiting for login.')
    return false
  }

  /**
   * Import cookies exported from a browser you already logged into. Useful when
   * the machine running the mirror has no display for the QR scan.
   */
  async importCookies(cookiesPath: string): Promise<void> {
    const raw: unknown = JSON.parse(await readFile(cookiesPath, 'utf8'))
    const list = Array.isArray(raw)
      ? raw
      : Array.isArray((raw as { cookies?: unknown })?.cookies)
        ? (raw as { cookies: Array<unknown> }).cookies
        : []
    if (list.length === 0) throw new Error(`no cookies found in ${cookiesPath}`)
    const context = await this.#browser()
    await context.addCookies(list as never)
    log.info(`Imported ${list.length} cookies into the profile.`)
  }

  async publish(draft: XhsDraft): Promise<PublishResult> {
    const context = await this.#browser()
    const page = context.pages()[0] ?? (await context.newPage())

    try {
      await page.goto(this.#publishUrl, { waitUntil: 'domcontentloaded' })

      if (await firstVisible(page, this.#selectors.loginMarkers, 3_000)) {
        return { ok: false, error: 'not logged in — run `ig2xhs login` first' }
      }

      // Select the composer that matches the note kind. The image tab is the
      // default on load, so a miss here is not fatal.
      const tab = await firstVisible(
        page,
        draft.kind === 'video'
          ? this.#selectors.videoTab
          : this.#selectors.imageTab,
        6_000,
      )
      if (tab) {
        await tab.click()
        await page.waitForTimeout(800)
      } else {
        log.debug(
          'xhs: composer tab not found, assuming default tab is correct',
        )
      }

      const input = await firstAttached(page, this.#selectors.fileInput, 15_000)
      if (!input) {
        return {
          ok: false,
          error: 'upload input not found (selectors may be stale)',
        }
      }
      await input.setInputFiles(draft.mediaPaths)
      log.debug(`xhs: uploading ${draft.mediaPaths.length} file(s)`)
      await this.#waitForUpload(page, draft)

      const titleInput = await firstVisible(
        page,
        this.#selectors.titleInput,
        20_000,
      )
      if (!titleInput) {
        return {
          ok: false,
          error: 'title field not found after upload (selectors may be stale)',
        }
      }
      await titleInput.fill('')
      await titleInput.type(draft.title, { delay: 15 })

      const editor = await firstVisible(
        page,
        this.#selectors.bodyEditor,
        10_000,
      )
      if (!editor) {
        return {
          ok: false,
          error: 'body editor not found (selectors may be stale)',
        }
      }
      const { prose, topics } = splitBodyAndTopics(draft)
      await editor.click()
      if (prose !== '') {
        // Typed rather than filled: the editor is a rich-text surface that
        // ignores programmatic value assignment.
        await this.#typeMultiline(page, prose)
      }
      if (topics.length > 0) {
        await page.keyboard.press('Enter')
        await this.#typeTopics(page, editor, topics)
      }
      await page.waitForTimeout(500)

      const buttonSelectors =
        this.#options.mode === 'draft'
          ? this.#selectors.draftButton
          : this.#selectors.publishButton
      const button = await firstVisible(page, buttonSelectors, 10_000)
      if (!button) {
        return {
          ok: false,
          error: `${this.#options.mode === 'draft' ? 'save draft' : 'publish'} button not found`,
        }
      }
      await button.click()

      if (this.#options.mode === 'draft') {
        await page.waitForTimeout(3_000)
        return { ok: true, skipped: true }
      }

      const success = await firstVisible(
        page,
        this.#selectors.successMarkers,
        45_000,
      )
      const noteId = await this.#extractNoteId(page)
      if (!success && !noteId) {
        await this.#screenshot(page, draft.sourceId)
        return {
          ok: false,
          error: 'no publish confirmation appeared; check the saved screenshot',
        }
      }
      return { ok: true, noteId }
    } catch (error) {
      await this.#screenshot(page, draft.sourceId)
      return {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      }
    }
  }

  /**
   * Wait for the uploader to finish. There is no single reliable "done" signal,
   * so this waits for an in-progress indicator to clear and for a preview to
   * appear, then settles — and gives up gracefully rather than hanging, because
   * the fields that follow are themselves gated on the upload completing.
   */
  async #waitForUpload(page: Page, draft: XhsDraft): Promise<void> {
    const uploadTimeout = draft.kind === 'video' ? 15 * 60_000 : 5 * 60_000
    const deadline = Date.now() + uploadTimeout
    const progress = page.locator('text=上传中').first()

    await page.waitForTimeout(1_500)
    while (Date.now() < deadline) {
      let busy = false
      try {
        busy = await progress.isVisible()
      } catch {
        busy = false
      }
      if (!busy) break
      await page.waitForTimeout(1_000)
    }

    const preview = await firstVisible(
      page,
      [
        '[class*="preview"] img',
        '[class*="img-container"] img',
        'video',
        '[class*="upload-success"]',
      ],
      30_000,
    )
    if (!preview)
      log.debug('xhs: no upload preview detected, continuing anyway')
    await page.waitForTimeout(1_000)
  }

  /** Enter forces a new block in Quill; Shift+Enter keeps it one paragraph. */
  async #typeMultiline(page: Page, text: string): Promise<void> {
    const lines = text.split('\n')
    for (const [index, line] of lines.entries()) {
      if (index > 0) await page.keyboard.press('Shift+Enter')
      if (line !== '') await page.keyboard.type(line, { delay: 8 })
    }
  }

  /**
   * Type each topic and accept the first suggestion so it binds to a real
   * Xiaohongshu topic. When no dropdown appears the tag stays plain text, which
   * is still valid — just not clickable.
   *
   * Accepting a suggestion means clicking outside the text flow, and the editor
   * rewrites its own content when it inserts the topic chip. Neither the focus
   * nor the caret position survives that reliably, so the caret is re-anchored
   * to the end of the body before every keystroke batch. Without this, only the
   * first topic lands and the rest are typed into nothing.
   */
  async #typeTopics(
    page: Page,
    editor: Locator,
    topics: Array<string>,
  ): Promise<void> {
    for (const topic of topics) {
      await this.#caretToEnd(page, editor)
      await page.keyboard.type(`#${topic}`, { delay: 25 })
      const option = await firstVisible(
        page,
        this.#selectors.topicOption,
        2_500,
      )
      if (option) {
        try {
          await option.click()
        } catch {
          await page.keyboard.press('Escape')
        }
      }
      await this.#caretToEnd(page, editor)
      await page.keyboard.type(' ')
      await page.waitForTimeout(200)
    }
  }

  /** Put focus back in the body editor with the caret after the last character. */
  async #caretToEnd(page: Page, editor: Locator): Promise<void> {
    try {
      await editor.click()
      // Clicking lands the caret wherever the pointer was; move it to the end.
      await page.keyboard.press('Control+End')
    } catch {
      // A click can be intercepted by a transient overlay; the following
      // keystrokes may still land, so this is not worth failing the publish for.
    }
  }

  /** Best effort: the note id shows up in the URL or in a link after publishing. */
  async #extractNoteId(page: Page): Promise<string | undefined> {
    await page.waitForTimeout(2_000)
    const fromUrl = /(?:explore|notes?|note_detail)\/([0-9a-f]{16,32})/i.exec(
      page.url(),
    )
    if (fromUrl?.[1]) return fromUrl[1]
    try {
      const href = await page
        .locator('a[href*="/explore/"]')
        .first()
        .getAttribute('href', { timeout: 3_000 })
      const match = href ? /\/explore\/([0-9a-f]{16,32})/i.exec(href) : null
      return match?.[1]
    } catch {
      return undefined
    }
  }

  async #screenshot(page: Page, sourceId: string): Promise<void> {
    const dir = this.#options.artifactsDir
    if (!dir) return
    try {
      await mkdir(dir, { recursive: true })
      const safeId = sourceId.replace(/[^a-zA-Z0-9._-]/g, '_')
      const path = join(dir, `${safeId}.png`)
      await page.screenshot({ path, fullPage: true })
      log.warn(`xhs: saved failure screenshot to ${path}`)
    } catch {
      // A screenshot failure must never mask the original error.
    }
  }

  async close(): Promise<void> {
    await this.#context?.close()
    this.#context = undefined
  }
}
