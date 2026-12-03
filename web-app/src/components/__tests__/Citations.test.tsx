import { afterEach, describe, expect, it } from 'vitest'
import { render, screen } from '@testing-library/react'
import type { ReactNode } from 'react'
import '@testing-library/jest-dom'
import { Citations } from '../Citations'
import { TranslationContext } from '@/i18n/context'
import i18n from '@/i18n/setup'

const originalLanguage = i18n.language
afterEach(() => i18n.changeLanguage(originalLanguage))

const withLocale = (locale: string, ui: ReactNode) => {
  i18n.changeLanguage(locale)
  return render(
    <TranslationContext.Provider value={{ t: i18n.t, i18n }}>
      {ui}
    </TranslationContext.Provider>
  )
}

describe('Citations copy', () => {
  it.each([
    ['en', '1 document citation', '1 web source'],
    ['zh-CN', '1 条文档引用', '1 个网页来源'],
  ])('localizes the citation headings in %s', (locale, ragHeading, webHeading) => {
    withLocale(
      locale,
      <Citations
        payload={{
          kind: 'rag',
          citations: [{ id: 'c1', text: 'snippet', score: 0.9, file_id: 'f1' }],
        }}
      />
    )
    expect(screen.getByText(ragHeading)).toBeInTheDocument()

    withLocale(
      locale,
      <Citations payload={{ kind: 'web', citations: [{ url: 'https://example.com/a' }] }} />
    )
    expect(screen.getByText(webHeading)).toBeInTheDocument()
  })

  it.each([
    ['en', '2 document citations', 'for “alpha”'],
    ['zh-CN', '2 条文档引用', '关于“alpha”'],
  ])('pluralizes and interpolates the query in %s', (locale, heading, forQuery) => {
    withLocale(
      locale,
      <Citations
        payload={{
          kind: 'rag',
          query: 'alpha',
          citations: [
            { id: 'c1', text: 'a', score: 0.9, file_id: 'f1' },
            { id: 'c2', text: 'b', score: 0.8, file_id: 'f2' },
          ],
        }}
      />
    )
    expect(screen.getByText(heading)).toBeInTheDocument()
    expect(screen.getByText(forQuery)).toBeInTheDocument()
  })

  it('updates the heading when the language changes without remounting', () => {
    const ui = (
      <Citations
        payload={{ kind: 'web', query: 'alpha', citations: [{ url: 'https://example.com/a' }] }}
      />
    )
    const view = withLocale('en', ui)
    expect(screen.getByText('1 web source')).toBeInTheDocument()

    i18n.changeLanguage('zh-CN')
    view.rerender(
      <TranslationContext.Provider value={{ t: i18n.t, i18n }}>{ui}</TranslationContext.Provider>
    )
    expect(screen.getByText('1 个网页来源')).toBeInTheDocument()
    expect(screen.getByText('关于“alpha”')).toBeInTheDocument()
  })
})
