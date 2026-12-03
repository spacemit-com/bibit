import { describe, expect, it } from 'vitest'
import i18n from '@/i18n/setup'
import { isTextInUiLanguage, nativeErrorDetail } from '../text-language'

describe('text written by someone other than the interface', () => {
  it('keeps Chinese originals out of a non-Chinese interface', () => {
    i18n.changeLanguage('en')
    expect(isTextInUiLanguage('连接已断开')).toBe(false)
    expect(isTextInUiLanguage('自动恢复未能完成当前任务（model_timeout）。')).toBe(false)
  })

  it('shows them to a Chinese interface', () => {
    i18n.changeLanguage('zh-CN')
    expect(isTextInUiLanguage('连接已断开')).toBe(true)
    // 英文原文在中文界面照样保留：它通常是 OS/工具的技术错误，是这条诊断唯一的证据。
    expect(isTextInUiLanguage("Permission denied: '/run/user/0/bianbu-agent'")).toBe(true)
  })

  it('never gates language-neutral identifiers', () => {
    i18n.changeLanguage('en')
    for (const value of ['', 'process_exited', 'model_timeout', 'HTTP 401']) {
      expect(isTextInUiLanguage(value)).toBe(true)
    }
  })

  // 设置页的 toast 标题已经是本地化文案，跨语言的原生错误串不能再挂在它下面
  // （例如 desktop_integration_set_global_shortcut 的「快捷键 ... 已被系统占用」）。
  it('drops native error details the reader cannot read', () => {
    i18n.changeLanguage('en')
    expect(nativeErrorDetail('快捷键 Super+Q 已被系统占用')).toBeUndefined()
    expect(nativeErrorDetail(new Error('快捷键 Super+Q 已被系统占用'))).toBeUndefined()
    expect(nativeErrorDetail(new Error('labwc config is not writable'))).toBe('labwc config is not writable')

    i18n.changeLanguage('zh-CN')
    expect(nativeErrorDetail('快捷键 Super+Q 已被系统占用')).toBe('快捷键 Super+Q 已被系统占用')
    i18n.changeLanguage('en')
  })
})
