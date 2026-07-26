/**
 * Selectors for creator.xiaohongshu.com.
 *
 * The creator studio is a private, frequently-rebuilt SPA with hashed class
 * names, so any single selector is a liability. Every field is therefore a list
 * of candidates tried in order, mixing stable signals (visible Chinese labels,
 * input types, contenteditable) with the class names current at time of writing.
 *
 * When the page changes, you do not need to edit this file: pass
 * `--selectors ./my-selectors.json` with the same shape and your entries are
 * tried first. `ig2xhs doctor` reports which candidate matched for each field.
 */
export interface SelectorSet {
  /** Tab that switches the composer to an image note. */
  imageTab: Array<string>
  /** Tab that switches the composer to a video note. */
  videoTab: Array<string>
  fileInput: Array<string>
  titleInput: Array<string>
  bodyEditor: Array<string>
  publishButton: Array<string>
  draftButton: Array<string>
  /** Any of these visible means the session is not logged in. */
  loginMarkers: Array<string>
  /** Any of these visible means the publish succeeded. */
  successMarkers: Array<string>
  /** Dropdown item shown after typing '#'. */
  topicOption: Array<string>
}

export const DEFAULT_SELECTORS: SelectorSet = {
  imageTab: [
    'text=上传图文',
    '.creator-tab:has-text("上传图文")',
    'div[role="tab"]:has-text("图文")',
  ],
  videoTab: [
    'text=上传视频',
    '.creator-tab:has-text("上传视频")',
    'div[role="tab"]:has-text("视频")',
  ],
  fileInput: ['input.upload-input[type="file"]', 'input[type="file"]'],
  titleInput: [
    'input[placeholder*="填写标题"]',
    'input[placeholder*="标题"]',
    '.d-text input',
    'input.c-input_inner',
  ],
  bodyEditor: [
    'div.ql-editor[contenteditable="true"]',
    '#post-textarea',
    'div[contenteditable="true"]',
    'textarea[placeholder*="正文"]',
  ],
  publishButton: [
    'button:has-text("发布")',
    '.publishBtn',
    'div.submit button:has-text("发布")',
  ],
  draftButton: ['button:has-text("存草稿")', 'button:has-text("保存草稿")'],
  loginMarkers: [
    'text=扫码登录',
    'text=手机号登录',
    '.login-container',
    'img.qrcode-img',
  ],
  successMarkers: ['text=发布成功', 'text=笔记发布成功', '.publish-success'],
  topicOption: [
    '.mention-item',
    '.topic-item',
    '[class*="topic-container"] li',
  ],
}

/** Merge user overrides ahead of the defaults so both are tried. */
export function mergeSelectors(
  overrides: Partial<Record<keyof SelectorSet, Array<string>>> | undefined,
): SelectorSet {
  if (!overrides) return DEFAULT_SELECTORS
  const merged = { ...DEFAULT_SELECTORS }
  for (const key of Object.keys(DEFAULT_SELECTORS) as Array<
    keyof SelectorSet
  >) {
    const extra = overrides[key]
    if (extra && extra.length > 0) {
      merged[key] = [...extra, ...DEFAULT_SELECTORS[key]]
    }
  }
  return merged
}
