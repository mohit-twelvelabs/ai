/**
 * Xiaohongshu publishing limits.
 *
 * These are the constraints the creator platform (creator.xiaohongshu.com)
 * enforces at upload time. They are not published as a formal spec and do drift,
 * so every one of them is overridable from config — see `config.ts`. Keeping
 * them in one place means a platform change is a one-line edit rather than a
 * hunt through the transform code.
 */
export const XHS_LIMITS = {
  /** Title input stops accepting characters past this length. */
  titleMaxChars: 20,
  /** Body editor cap, counted in characters (not bytes). */
  bodyMaxChars: 1000,
  /** An image note accepts at most this many images. */
  maxImages: 18,
  /** A video note accepts exactly one video. */
  maxVideos: 1,
  imageMaxBytes: 20 * 1024 * 1024,
  videoMaxBytes: 1024 * 1024 * 1024,
  /** Long-form video needs a verified account; the common ceiling is 5 minutes. */
  videoMaxSeconds: 300,
  /** Extensions the image uploader accepts. Anything else needs converting. */
  imageExtensions: ['.jpg', '.jpeg', '.png', '.webp'],
  videoExtensions: ['.mp4', '.mov'],
  /** More topics than this and the editor starts dropping them silently. */
  maxTopics: 10,
} as const

export type XhsLimits = {
  -readonly [K in keyof typeof XHS_LIMITS]: (typeof XHS_LIMITS)[K] extends ReadonlyArray<string>
    ? Array<string>
    : number
}

/** A mutable copy of the defaults, so config overrides never mutate the source. */
export function defaultLimits(): XhsLimits {
  return {
    titleMaxChars: XHS_LIMITS.titleMaxChars,
    bodyMaxChars: XHS_LIMITS.bodyMaxChars,
    maxImages: XHS_LIMITS.maxImages,
    maxVideos: XHS_LIMITS.maxVideos,
    imageMaxBytes: XHS_LIMITS.imageMaxBytes,
    videoMaxBytes: XHS_LIMITS.videoMaxBytes,
    videoMaxSeconds: XHS_LIMITS.videoMaxSeconds,
    imageExtensions: [...XHS_LIMITS.imageExtensions],
    videoExtensions: [...XHS_LIMITS.videoExtensions],
    maxTopics: XHS_LIMITS.maxTopics,
  }
}
