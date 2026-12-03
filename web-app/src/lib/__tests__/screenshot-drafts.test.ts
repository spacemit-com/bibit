import { beforeEach, describe, expect, it, vi } from 'vitest'
import { discardScreenshotDraft, discardScreenshotPaths, resetScreenshotDiscardCache } from '../screenshot-drafts'

const native = vi.hoisted(() => ({ invoke: vi.fn() }))
vi.mock('@tauri-apps/api/core', () => ({ invoke: native.invoke }))

beforeEach(() => {
  native.invoke.mockReset().mockResolvedValue(undefined)
  resetScreenshotDiscardCache()
})

describe('截图草稿清理', () => {
  const draft = { id: 'shot-1', name: 'shot.png', type: 'image' as const, screenshot: true,
    path: '/run/shot.png', filePath: 'attachments/shot.png', screenshotSessionId: 's1' }

  it('普通附件已上传后只清理本地截图，不调用远端删除', async () => {
    await discardScreenshotDraft({ ...draft, path: '/run/shot-upload.png' })
    expect(native.invoke.mock.calls.map(([name]) => name)).toEqual([
      'screenshot_discard',
    ])
    expect(native.invoke).toHaveBeenCalledWith('screenshot_discard', { paths: ['/run/shot-upload.png'] })
  })

  it('本地清理失败不伪装成成功', async () => {
    native.invoke.mockRejectedValue(new Error('permission denied'))
    await expect(discardScreenshotDraft({ ...draft, path: '/run/shot-failure.png' })).rejects.toThrow('permission denied')
  })

  it('清理本地草稿不需要 Runtime 或会话上传身份', async () => {
    await discardScreenshotDraft({ ...draft, path: '/run/shot-local.png', screenshotSessionId: undefined })
    expect(native.invoke).toHaveBeenCalledExactlyOnceWith('screenshot_discard', { paths: ['/run/shot-local.png'] })
    native.invoke.mockClear()
    await discardScreenshotDraft({ ...draft, path: undefined })
    expect(native.invoke).not.toHaveBeenCalled()
  })

  it('并发或成功后的重复清理只调用一次', async () => {
    let finish!: () => void
    native.invoke.mockReturnValue(new Promise<void>(resolve => { finish = resolve }))
    const path = '/run/shot-dedupe.png'
    const first = discardScreenshotDraft({ ...draft, path })
    const second = discardScreenshotDraft({ ...draft, path })
    expect(native.invoke).toHaveBeenCalledExactlyOnceWith('screenshot_discard', { paths: [path] })
    finish()
    await Promise.all([first, second])
    await discardScreenshotDraft({ ...draft, path })
    expect(native.invoke).toHaveBeenCalledTimes(1)
  })

  it('成功路径缓存保持有界', async () => {
    for (let index = 0; index < 257; index++) await discardScreenshotPaths([`/run/shot-${index}.png`])
    await discardScreenshotPaths(['/run/shot-0.png'])
    expect(native.invoke).toHaveBeenLastCalledWith('screenshot_discard', { paths: ['/run/shot-0.png'] })
  })
})
