/**
 * Unified attachment type for images, documents, and audio
 */
export type Attachment = {
  name: string
  type: 'image' | 'document' | 'audio' | 'video'

  /** For audio attachments: 'wav' or 'mp3' per llama.cpp mtmd support. */
  audioFormat?: 'wav' | 'mp3'
  /** Audio/video duration in seconds (decoded client-side for the chip preview). */
  durationSec?: number

  // Common fields
  size?: number
  chunkCount?: number
  processing?: boolean
  processed?: boolean
  error?: string
  /** Runtime 上传回执里的 workspace 相对路径，发送时作为附件引用。 */
  filePath?: string
  /** Runtime 派生的预览地址（目录上传没有）。 */
  previewUrl?: string
  /** Runtime 归类出的模型侧类型：image / video / file / directory。 */
  runtimeFileType?: string
  runtimeFileGrantId?: string
  /** Marks an attachment bound to a runtime session, so removal paths can
   *  distinguish it from an injected vector-DB document (which shares `id`). */
  runtime?: boolean
  /** 截图在发送前只保存本地路径，沿用按 target/session 分区的草稿。 */
  screenshot?: boolean
  /** 截图及普通附件在新会话上传失败后仍绑定原会话，不能随组件重建丢失。 */
  screenshotSessionId?: string
  /** Runtime 已接受消息；本地清理失败时继续展示，但不能再进入发送集合。 */
  submitted?: boolean
  /** 首发交接或在途输入尚未确认；禁止删除/替换原图。 */
  screenshotPendingMessageId?: string
  /** unknown 回执重试时整批附件复用原正文；标记存在表示该附件属于待重试批次。 */
  unknownRetryContent?: string

  // For images (before upload)
  base64?: string
  dataUrl?: string
  mimeType?: string
  contentHash?: string // Used for deduplication (different files can have same name)

  // For documents (local files)
  path?: string
  fileType?: string // e.g., 'pdf', 'docx'
  parseMode?: 'auto' | 'inline' | 'embeddings' | 'prompt'

  // After processing (images uploaded, documents ingested)
  id?: string
  injectionMode?: 'inline' | 'embeddings'
  inlineContent?: string
}

export const MAX_SCREENSHOT_DRAFTS = 5
export type ScreenshotCapture = { id: string; path: string; provider: string; sessionId?: string | null; targetId: string; voiceInputRevision?: string }

export function createScreenshotAttachment(capture: ScreenshotCapture): Attachment {
  return { id: capture.id, name: capture.path.split('/').pop() ?? 'screenshot.png',
    type: 'image', mimeType: 'image/png', runtime: true, path: capture.path,
    screenshot: true,
    screenshotSessionId: capture.sessionId ?? undefined }
}

/**
 * Helper to create image attachment
 */
export function createImageAttachment(data: {
  name: string
  base64: string
  dataUrl: string
  mimeType: string
  size: number
}): Attachment {
  return {
    ...data,
    type: 'image',
  }
}

/**
 * Helper to create audio attachment
 */
export function createAudioAttachment(data: {
  name: string
  base64: string
  dataUrl: string
  mimeType: string
  audioFormat: 'wav' | 'mp3'
  size: number
  durationSec?: number
}): Attachment {
  return {
    ...data,
    type: 'audio',
  }
}

/**
 * Helper to create video attachment
 */
export function createVideoAttachment(data: {
  name: string
  base64: string
  dataUrl: string
  mimeType: string
  size: number
  durationSec?: number
}): Attachment {
  return {
    ...data,
    type: 'video',
  }
}

/**
 * Helper to create document attachment
 */
export function createDocumentAttachment(data: {
  name: string
  path: string
  fileType?: string
  size?: number
  parseMode?: 'auto' | 'inline' | 'embeddings' | 'prompt'
}): Attachment {
  return {
    ...data,
    type: 'document',
  }
}
