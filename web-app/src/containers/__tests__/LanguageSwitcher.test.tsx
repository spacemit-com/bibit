import { beforeEach, describe, expect, it } from 'vitest'
import { render, screen } from '@testing-library/react'
import '@testing-library/jest-dom'
import LanguageSwitcher from '../LanguageSwitcher'
import { TranslationContext } from '@/i18n/context'
import i18n from '@/i18n/setup'
import { useGeneralSetting } from '@/hooks/useGeneralSetting'

describe('LanguageSwitcher copy', () => {
  beforeEach(() => {
    useGeneralSetting.setState({ currentLanguage: 'system' })
  })

  it.each([
    ['en', 'System'],
    ['zh-CN', '系统'],
  ])('localizes the system option in %s', (locale, label) => {
    i18n.changeLanguage(locale)
    render(
      <TranslationContext.Provider value={{ t: i18n.t, i18n }}>
        <LanguageSwitcher />
      </TranslationContext.Provider>
    )
    expect(screen.getByRole('button')).toHaveTextContent(label)
  })
})
