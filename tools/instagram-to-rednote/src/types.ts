/** Shared domain types for the Instagram -> RedNote (Xiaohongshu) mirror. */

export type MediaKind = 'image' | 'video'

/** One media file belonging to a source post. */
export interface SourceMedia {
  kind: MediaKind
  /** Remote URL to download from. Set by API-backed sources. */
  url?: string
  /** Absolute path on disk. Set by the data-export source. */
  path?: string
  /** Original filename, used to pick an extension when downloading. */
  filename?: string
}

/** A post as it exists on Instagram, normalised across every source. */
export interface SourcePost {
  /** Stable, source-scoped id. Used as the dedupe key in the state store. */
  id: string
  /** Raw Instagram caption, newlines and hashtags intact. */
  caption: string
  /** ISO-8601 timestamp of when the post was created. */
  takenAt: string
  permalink?: string
  media: Array<SourceMedia>
}

/** A post that has been transformed into something Xiaohongshu will accept. */
export interface XhsDraft {
  sourceId: string
  /** Xiaohongshu notes are either an image note (1-18 images) or a video note (1 video). */
  kind: MediaKind
  /** <= XHS_LIMITS.titleMaxChars grapheme clusters. */
  title: string
  /** <= XHS_LIMITS.bodyMaxChars grapheme clusters, topics already appended. */
  body: string
  /** Topic tags without the leading '#'. Already reflected in `body`. */
  topics: Array<string>
  /** Absolute paths of the local files to upload, in order. */
  mediaPaths: Array<string>
  takenAt: string
  permalink?: string
  /** Non-fatal notes produced while transforming (dropped media, truncation, ...). */
  warnings: Array<string>
}

export type PostStatus = 'pending' | 'published' | 'failed' | 'skipped'

export interface PostRecord {
  status: PostStatus
  /** Xiaohongshu note id, when the publisher could determine it. */
  noteId?: string
  /** ISO-8601 timestamp of the terminal state transition. */
  updatedAt: string
  attempts: number
  error?: string
  title?: string
}

export interface StateShape {
  version: 1
  posts: Record<string, PostRecord>
}

/** Result of handing a draft to a publish target. */
export interface PublishResult {
  ok: boolean
  noteId?: string
  error?: string
  /** True when the target intentionally did not publish (dry run / draft mode). */
  skipped?: boolean
}

export interface PublishTarget {
  readonly name: string
  publish(draft: XhsDraft): Promise<PublishResult>
  close(): Promise<void>
}
