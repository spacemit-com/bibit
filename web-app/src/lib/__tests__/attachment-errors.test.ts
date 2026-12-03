import { afterEach, describe, expect, it, vi } from 'vitest'
import { toast } from 'sonner'
import i18n from '@/i18n/setup'
import { processAttachmentsForSend } from '../attachmentProcessing'
import { failureSummary, operationFailure } from '../operation-failure'

// Toast assertions need the module-level mock, otherwise sonner would render
// into jsdom and the description could not be inspected.
vi.mock('sonner', () => ({ toast: { error: vi.fn() } }))

const descriptionOf = (index = -1): string => {
  const calls = vi.mocked(toast.error).mock.calls
  const call = calls.at(index)
  return String(call?.[1]?.description ?? '')
}

const titleOf = (index = -1): string => {
  const calls = vi.mocked(toast.error).mock.calls
  return String(calls.at(index)?.[0] ?? '')
}

const documentHub = (failure: unknown) => ({
  uploads: () => ({
    ingestImage: vi.fn(),
    ingestFileAttachment: vi.fn().mockRejectedValue(failure),
  }),
  rag: () => ({ parseDocument: vi.fn().mockResolvedValue(undefined) }),
})

const imageHub = (failure: unknown) => ({
  uploads: () => ({
    ingestImage: vi.fn().mockRejectedValue(failure),
    ingestFileAttachment: vi.fn(),
  }),
  rag: () => ({ parseDocument: vi.fn() }),
})

afterEach(() => {
  i18n.changeLanguage('en')
  vi.mocked(toast.error).mockClear()
})

describe('attachment ingestion user errors', () => {
  it('shows the operation fallback instead of a raw OS detail (document)', async () => {
    i18n.changeLanguage('en')
    const raw = "EACCES: permission denied, open '/home/user/private/report.pdf'"
    const hub = documentHub(new Error(raw))

    await expect(
      processAttachmentsForSend({
        attachments: [
          {
            name: 'report.pdf',
            type: 'document',
            path: '/home/user/private/report.pdf',
          },
        ],
        threadId: 'thread-1',
        serviceHub: hub as never,
        parsePreference: 'embeddings',
      })
    ).rejects.toThrow()

    expect(titleOf()).toBe(i18n.t('common:indexAttachmentsFailed'))
    expect(descriptionOf()).toBe(
      i18n.t('common:attachmentErrors.ingestDocumentFailed')
    )
    expect(descriptionOf()).not.toContain('EACCES')
    expect(descriptionOf()).not.toContain('/home/user')
  })

  it('shows the operation fallback instead of a raw OS detail (image)', async () => {
    i18n.changeLanguage('en')
    const raw = 'failed to write /tmp/attachment: No space left on device (os error 28)'
    const hub = imageHub(new Error(raw))

    await expect(
      processAttachmentsForSend({
        attachments: [{ name: 'photo.png', type: 'image' }],
        threadId: 'thread-1',
        serviceHub: hub as never,
        parsePreference: 'auto',
      })
    ).rejects.toThrow()

    expect(titleOf()).toBe(i18n.t('common:ingestImageFailed'))
    expect(descriptionOf()).toBe(
      i18n.t('common:attachmentErrors.ingestImageFailed')
    )
    expect(descriptionOf()).not.toContain('No space left')
    expect(descriptionOf()).not.toContain('/tmp/attachment')
  })

  it('uses the localized runtime summary for a known error code', async () => {
    i18n.changeLanguage('en')
    const hub = imageHub({
      code: 'internal_error',
      message: '附件暂存目录不可用',
      recoverable: false,
    })

    await expect(
      processAttachmentsForSend({
        attachments: [{ name: 'photo.png', type: 'image' }],
        threadId: 'thread-1',
        serviceHub: hub as never,
        parsePreference: 'auto',
      })
    ).rejects.toThrow()

    // Known code wins over the payload copy; the raw provider text stays out of
    // the toast (it remains in the thrown error / console for diagnostics).
    expect(descriptionOf()).toBe(i18n.t('trace:diagnostic.internal_error'))
    expect(descriptionOf()).not.toContain('附件暂存目录不可用')
    expect(descriptionOf()).not.toContain('internal_error')
  })

  it('localizes both a known code and an unknown fallback in Chinese', async () => {
    i18n.changeLanguage('zh-CN')
    const hub = documentHub(new Error('read failed'))

    await expect(
      processAttachmentsForSend({
        attachments: [{ name: 'doc.pdf', type: 'document', path: '/doc.pdf' }],
        threadId: 'thread-1',
        serviceHub: hub as never,
        parsePreference: 'embeddings',
      })
    ).rejects.toThrow()

    expect(descriptionOf()).toBe(
      i18n.t('common:attachmentErrors.ingestDocumentFailed')
    )
    expect(descriptionOf()).toContain('无法处理')
  })
})

describe('persistent attachment failure copy', () => {
  it('keeps a descriptor that retranslates on language switch', () => {
    const failure = operationFailure(
      'common:attachmentErrors.uploadFailed',
      new Error('EACCES: permission denied')
    )

    i18n.changeLanguage('en')
    const english = failureSummary(failure)
    expect(english).toBe(i18n.t('common:attachmentErrors.uploadFailed'))
    expect(english).toContain('Try again')

    i18n.changeLanguage('zh-CN')
    const chinese = failureSummary(failure)
    expect(chinese).toBe('无法上传附件，请重试。')
    expect(chinese).not.toBe(english)
    // Neither translation leaks the native detail.
    expect(chinese).not.toContain('EACCES')
  })

  it('uses the known runtime summary after a language switch too', () => {
    const failure = operationFailure('common:attachmentErrors.ingestImageFailed', {
      code: 'internal_error',
      message: '附件暂存目录不可用',
    })

    i18n.changeLanguage('zh-CN')
    expect(failureSummary(failure)).toBe(
      i18n.t('trace:diagnostic.internal_error')
    )
    expect(failureSummary(failure)).not.toContain('附件暂存目录不可用')
  })

  it.each([
    'readFailed',
    'attachFailed',
    'removeFailed',
    'uploadFailed',
    'ingestImageFailed',
    'ingestDocumentFailed',
  ])('ships attachmentErrors.%s in both locales', (key) => {
    i18n.changeLanguage('en')
    const english = i18n.t(`common:attachmentErrors.${key}`)
    i18n.changeLanguage('zh-CN')
    const chinese = i18n.t(`common:attachmentErrors.${key}`)
    expect(english).not.toBe(`common:attachmentErrors.${key}`)
    expect(chinese).not.toBe(`common:attachmentErrors.${key}`)
    expect(english).not.toBe(chinese)
  })
})
