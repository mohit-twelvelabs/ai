import { createServer } from 'node:http'
import type { Server } from 'node:http'
import { existsSync } from 'node:fs'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { XhsWebTarget } from './xhs-web.ts'
import { setLogLevel } from '../util/log.ts'
import type { XhsDraft } from '../types.ts'

setLogLevel('silent')

/**
 * Drives the real Playwright publisher against a local fixture that mimics the
 * creator studio's DOM: the same visible labels, the hidden file input, the
 * Quill-style contenteditable body, the '#' topic dropdown, and the success
 * marker.
 *
 * This is the only test that exercises `publish()` itself — tab selection,
 * upload waiting, typing, topic binding, the publish click, and note-id
 * extraction. It cannot catch Xiaohongshu changing its markup (nothing local
 * can), but it does catch the flow logic regressing, which is the part we own.
 */

/** Fixture page. Reports whatever it received back to the server on publish. */
const FIXTURE_HTML = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>发布笔记</title>
<style>.hidden{display:none}#file{position:absolute;opacity:0;width:1px;height:1px}</style>
</head><body>
  <div class="creator-tab" id="tab-image">上传图文</div>
  <div class="creator-tab" id="tab-video">上传视频</div>
  <input class="upload-input" id="file" type="file" multiple>
  <div id="preview" class="hidden"><img id="preview-img" alt="preview"></div>
  <div id="after-upload" class="hidden">
    <input id="title" placeholder="填写标题会有更多赞哦～">
    <div id="body" class="ql-editor" contenteditable="true"></div>
    <div id="dropdown" class="hidden"><div class="mention-item" id="topic-option">话题</div></div>
    <button id="publish">发布</button>
    <button id="draft">存草稿</button>
  </div>
  <div id="success" class="hidden">发布成功</div>
  <a id="note-link" class="hidden" href="/explore/65f0a1b2c3d4e5f60718293a">查看笔记</a>
<script>
  const state = { tab: null, files: [], title: '', body: '', boundTopics: [] }

  document.getElementById('tab-image').onclick = () => { state.tab = 'image' }
  document.getElementById('tab-video').onclick = () => { state.tab = 'video' }

  document.getElementById('file').onchange = (event) => {
    state.files = [...event.target.files].map((f) => f.name)
    // Mirror the real flow: a preview appears, then the fields become usable.
    document.getElementById('preview').classList.remove('hidden')
    document.getElementById('preview-img').src =
      'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7'
    setTimeout(() => document.getElementById('after-upload').classList.remove('hidden'), 150)
  }

  const bodyEl = document.getElementById('body')
  const dropdown = document.getElementById('dropdown')
  // Show the topic picker while the caret sits in a '#token', like the real editor.
  bodyEl.addEventListener('input', () => {
    const text = bodyEl.innerText
    const tail = text.slice(text.lastIndexOf('#'))
    const inTag = text.includes('#') && !/\\s/.test(tail) && tail.length > 1
    dropdown.classList.toggle('hidden', !inTag)
  })

  document.getElementById('topic-option').onclick = () => {
    const text = bodyEl.innerText
    const start = text.lastIndexOf('#')
    const tag = text.slice(start + 1)
    state.boundTopics.push(tag)
    // The real editor replaces the typed token with a bound topic chip.
    bodyEl.innerText = text.slice(0, start) + '#' + tag + '[话题]'
    dropdown.classList.add('hidden')
  }

  function report(kind) {
    state.title = document.getElementById('title').value
    state.body = bodyEl.innerText
    return fetch('/result', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ kind, ...state }),
    })
  }

  document.getElementById('publish').onclick = async () => {
    await report('publish')
    document.getElementById('success').classList.remove('hidden')
    document.getElementById('note-link').classList.remove('hidden')
  }
  document.getElementById('draft').onclick = () => report('draft')
</script>
</body></html>`

interface Submission {
  kind: string
  tab: string | null
  files: Array<string>
  title: string
  body: string
  boundTopics: Array<string>
}

let server: Server
let baseUrl: string
let submissions: Array<Submission> = []

function browserAvailable(): boolean {
  try {
    // Resolved without launching, so an absent browser skips instead of failing.
    const path = require('playwright').chromium.executablePath()
    return typeof path === 'string' && existsSync(path)
  } catch {
    return false
  }
}

beforeAll(async () => {
  server = createServer((request, response) => {
    if (request.method === 'POST' && request.url === '/result') {
      const chunks: Array<Buffer> = []
      request.on('data', (chunk: Buffer) => chunks.push(chunk))
      request.on('end', () => {
        submissions.push(
          JSON.parse(Buffer.concat(chunks).toString('utf8')) as Submission,
        )
        response.writeHead(200).end('ok')
      })
      return
    }
    response
      .writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      .end(FIXTURE_HTML)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  const port =
    typeof address === 'object' && address !== null ? address.port : 0
  baseUrl = `http://127.0.0.1:${port}/`
})

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()))
})

async function fixtureDraft(
  overrides: Partial<XhsDraft> = {},
): Promise<XhsDraft> {
  const dir = await mkdtemp(join(tmpdir(), 'ig2xhs-int-'))
  const image = join(dir, 'beach.jpg')
  await writeFile(image, 'jpeg-bytes')
  return {
    sourceId: 'ig:integration',
    kind: 'image',
    title: 'Sunset in Lisbon',
    body: 'Warmest evening of the trip\n\n#travel #sunset',
    topics: ['travel', 'sunset'],
    mediaPaths: [image],
    takenAt: '2024-05-01T00:00:00.000Z',
    warnings: [],
    ...overrides,
  }
}

async function makeTarget(mode: 'publish' | 'draft'): Promise<XhsWebTarget> {
  const profile = await mkdtemp(join(tmpdir(), 'ig2xhs-profile-'))
  return new XhsWebTarget({
    profileDir: profile,
    mode,
    headless: true,
    timeoutMs: 15_000,
    publishUrl: baseUrl,
    artifactsDir: join(profile, 'artifacts'),
  })
}

describe.runIf(browserAvailable())(
  'XhsWebTarget against a fixture creator studio',
  () => {
    it('selects the image tab, uploads, types the copy, binds topics, and publishes', async () => {
      submissions = []
      const target = await makeTarget('publish')
      const draft = await fixtureDraft()

      const result = await target.publish(draft)
      await target.close()

      expect(result.ok).toBe(true)
      // The success marker and the note id both come from the page.
      expect(result.noteId).toBe('65f0a1b2c3d4e5f60718293a')

      expect(submissions).toHaveLength(1)
      const submitted = submissions[0]
      expect(submitted?.kind).toBe('publish')
      expect(submitted?.tab).toBe('image')
      expect(submitted?.files).toEqual(['beach.jpg'])
      expect(submitted?.title).toBe('Sunset in Lisbon')
      // Prose typed as prose; the trailing topic line was not typed literally.
      expect(submitted?.body).toContain('Warmest evening of the trip')
      // Each topic was accepted from the dropdown, not left as plain text.
      expect(submitted?.boundTopics).toEqual(['travel', 'sunset'])
      expect(submitted?.body).toContain('[话题]')
    }, 120_000)

    it('selects the video tab for a video note', async () => {
      submissions = []
      const dir = await mkdtemp(join(tmpdir(), 'ig2xhs-int-'))
      const video = join(dir, 'reel.mp4')
      await writeFile(video, 'mp4-bytes')
      const target = await makeTarget('publish')

      await target.publish(
        await fixtureDraft({
          kind: 'video',
          mediaPaths: [video],
          topics: [],
          body: 'A clip',
        }),
      )
      await target.close()

      expect(submissions[0]?.tab).toBe('video')
      expect(submissions[0]?.files).toEqual(['reel.mp4'])
    }, 120_000)

    it('stops at save-draft in draft mode and reports the post as not published', async () => {
      submissions = []
      const target = await makeTarget('draft')

      const result = await target.publish(await fixtureDraft())
      await target.close()

      expect(result.ok).toBe(true)
      // `skipped` is what keeps the pipeline from recording it as published.
      expect(result.skipped).toBe(true)
      expect(submissions[0]?.kind).toBe('draft')
    }, 120_000)

    it('reports a clear error when the page is not the creator studio', async () => {
      const profile = await mkdtemp(join(tmpdir(), 'ig2xhs-profile-'))
      const target = new XhsWebTarget({
        profileDir: profile,
        mode: 'publish',
        headless: true,
        timeoutMs: 3_000,
        publishUrl: 'data:text/html,<html><body>nothing here</body></html>',
        artifactsDir: join(profile, 'artifacts'),
      })

      const result = await target.publish(await fixtureDraft())
      await target.close()

      expect(result.ok).toBe(false)
      expect(result.error).toMatch(/upload input not found/)
    }, 120_000)
  },
)
