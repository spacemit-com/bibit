import { beforeEach, describe, expect, it, vi } from 'vitest'
import i18n, { registerFeatureLocales, subscribeFeatureLocales } from './setup'

describe('Feature locale registration', () => {
  beforeEach(() => {
    delete i18n.resources.en?.store
  })

  it('registers resources under the feature namespace', () => {
    registerFeatureLocales('store', { en: { title: 'Agent Store' } })
    expect(i18n.t('store:title')).toBe('Agent Store')
  })

  it('keeps <html lang> in step with the resolved language', () => {
    i18n.changeLanguage('zh-CN')
    expect(document.documentElement.lang).toBe('zh-CN')
    i18n.changeLanguage('en')
    expect(document.documentElement.lang).toBe('en')
  })

  it('does not partially mutate resources when validation fails', () => {
    expect(() =>
      registerFeatureLocales('store', { en: { title: 'Store' }, zh: null as never })
    ).toThrow('Invalid Feature locale resources')
    expect(i18n.resources.en?.store).toBeUndefined()
  })

  // 插件包晚于首帧求值，注册时必须通知订阅方，否则界面停在兜底标题上。
  it('notifies subscribers so late registrations reach the next render', () => {
    const listener = vi.fn()
    const unsubscribe = subscribeFeatureLocales(listener)
    registerFeatureLocales('store', { en: { title: 'Agent Store' } })
    expect(listener).toHaveBeenCalledTimes(1)
    unsubscribe()
    registerFeatureLocales('store', { en: { title: 'Store' } })
    expect(listener).toHaveBeenCalledTimes(1)
  })

  // 首帧读的是宿主词典（boot() 在 renderRoot 之前加载完），插件包里的词典那时还没到。
  // 这条断言把"不点击也能看到中文"钉在数据上：宿主副本与插件现名脱节过一次。
  it('ships a first-paint title for plugin navigation in both languages', () => {
    expect(i18n.resources.en?.['agent-hub']).toMatchObject({ title: 'Capabilities' })
    expect(i18n.resources['zh-CN']?.['agent-hub']).toMatchObject({ title: '能力中心' })
  })
})
