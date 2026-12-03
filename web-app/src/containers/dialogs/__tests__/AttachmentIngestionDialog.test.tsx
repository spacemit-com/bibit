import { afterEach, describe, expect, it } from 'vitest'
import { render, screen } from '@testing-library/react'
import '@testing-library/jest-dom'
import AttachmentIngestionDialog from '../AttachmentIngestionDialog'
import { TranslationContext } from '@/i18n/context'
import i18n from '@/i18n/setup'
import { useAttachmentIngestionPrompt } from '@/hooks/useAttachmentIngestionPrompt'

const originalLanguage = i18n.language
const openWith = (totalCount: number) =>
  useAttachmentIngestionPrompt.setState({
    isModalOpen: true,
    currentAttachment: { name: 'report.pdf', size: 12 },
    currentIndex: 0,
    totalCount,
    sizeThreshold: 1024,
    resolver: null,
  })

afterEach(() => {
  i18n.changeLanguage(originalLanguage)
  useAttachmentIngestionPrompt.setState({
    isModalOpen: false,
    currentAttachment: null,
    currentIndex: 0,
    totalCount: 0,
  })
})

const withLocale = (locale: string) => {
  i18n.changeLanguage(locale)
  return render(
    <TranslationContext.Provider value={{ t: i18n.t, i18n }}>
      <AttachmentIngestionDialog />
    </TranslationContext.Provider>
  )
}

describe('AttachmentIngestionDialog copy', () => {
  it.each([
    ['en', '(1 of 3)'],
    ['zh-CN', '（第 1 个，共 3 个）'],
  ])('localizes the attachment counter in %s', (locale, counter) => {
    openWith(3)
    withLocale(locale)
    expect(screen.getByText(counter)).toBeInTheDocument()
  })

  it('hides the counter when only one attachment needs a choice', () => {
    openWith(1)
    withLocale('en')
    expect(screen.queryByText(/\(1 of 1\)/)).not.toBeInTheDocument()
  })
})
