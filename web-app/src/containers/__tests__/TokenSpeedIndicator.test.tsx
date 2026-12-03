import { afterEach, describe, expect, it } from 'vitest'
import { render, screen } from '@testing-library/react'
import type { ReactNode } from 'react'
import '@testing-library/jest-dom'
import { TokenSpeedIndicator } from '../TokenSpeedIndicator'
import { TranslationContext } from '@/i18n/context'
import i18n from '@/i18n/setup'
import { useInterfaceSettings } from '@/hooks/useInterfaceSettings'

const originalLanguage = i18n.language
afterEach(() => i18n.changeLanguage(originalLanguage))

const metadata = { tokenSpeed: { tokenSpeed: 20, tokenCount: 12 } }

const withLocale = (locale: string, ui: ReactNode) => {
  i18n.changeLanguage(locale)
  return render(
    <TranslationContext.Provider value={{ t: i18n.t, i18n }}>
      {ui}
    </TranslationContext.Provider>
  )
}

describe('TokenSpeedIndicator copy', () => {
  it.each([
    ['en', '20 tokens/sec', '(12 tokens)'],
    ['zh-CN', '20 Token/秒', '（12 Token）'],
  ])('localizes the inline units in %s', (locale, speed, tokens) => {
    useInterfaceSettings.setState({ showTokenSpeed: true })
    withLocale(locale, <TokenSpeedIndicator metadata={metadata} />)
    expect(screen.getByText(speed)).toBeInTheDocument()
    expect(screen.getByText(tokens)).toBeInTheDocument()
  })

  it('updates the units when the language changes without remounting', () => {
    useInterfaceSettings.setState({ showTokenSpeed: true })
    const ui = <TokenSpeedIndicator metadata={metadata} />
    const view = withLocale('en', ui)
    expect(screen.getByText('20 tokens/sec')).toBeInTheDocument()

    i18n.changeLanguage('zh-CN')
    view.rerender(
      <TranslationContext.Provider value={{ t: i18n.t, i18n }}>{ui}</TranslationContext.Provider>
    )
    expect(screen.getByText('20 Token/秒')).toBeInTheDocument()
    expect(screen.getByText('（12 Token）')).toBeInTheDocument()
  })
})
