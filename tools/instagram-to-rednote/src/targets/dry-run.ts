import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { log } from '../util/log.ts'
import type { PublishResult, PublishTarget, XhsDraft } from '../types.ts'

/**
 * A target that writes each note to disk instead of uploading it.
 *
 * This is what `--dry-run` uses, and it is the honest way to review a migration
 * before it touches the account: you get the exact title, body, topics, and file
 * list that the browser publisher would submit.
 */
export class DryRunTarget implements PublishTarget {
  readonly name = 'dry-run'
  #outputDir: string

  constructor(outputDir: string) {
    this.#outputDir = outputDir
  }

  async publish(draft: XhsDraft): Promise<PublishResult> {
    await mkdir(this.#outputDir, { recursive: true })
    const safeId = draft.sourceId.replace(/[^a-zA-Z0-9._-]/g, '_')
    const path = join(this.#outputDir, `${safeId}.json`)
    await writeFile(path, `${JSON.stringify(draft, null, 2)}\n`, 'utf8')

    log.out(
      `--- ${draft.sourceId} (${draft.kind}, ${draft.takenAt.slice(0, 10)})`,
    )
    log.out(`    title:  ${draft.title}`)
    // Print the whole body, indented — this preview is the thing users review
    // before anything goes live, so hiding lines would defeat the purpose.
    const bodyLines = draft.body.split('\n')
    log.out(`    body:   ${bodyLines[0] ?? ''}`)
    for (const line of bodyLines.slice(1)) log.out(`            ${line}`)
    log.out(
      `    topics: ${draft.topics.map((t) => `#${t}`).join(' ') || '(none)'}`,
    )
    log.out(`    files:  ${draft.mediaPaths.length}`)
    for (const path of draft.mediaPaths) log.out(`            ${path}`)
    for (const warning of draft.warnings) log.out(`    warn:   ${warning}`)

    return { ok: true, skipped: true }
  }

  async close(): Promise<void> {
    // Nothing to tear down.
  }
}
