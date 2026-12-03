import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { TranslationContext } from '@/i18n/context'
import i18n from '@/i18n/setup'
import { GeneratedFilesCard } from '@/components/GeneratedFilesCard'

type GeneratedFile = {
  id: string
  name: string
  path?: string
  url?: string
  source: 'artifact' | 'tool' | 'answer'
}

const h = vi.hoisted(() => ({ invoke: vi.fn() }))
vi.mock('@tauri-apps/api/core', () => ({ invoke: (...args: unknown[]) => h.invoke(...args) }))

const LOOPBACK = 'http://127.0.0.1:48123'
const REMOTE = 'https://remote.example'
const path = '/tmp/out/报告.txt'

const wrap = (children: React.ReactNode) => (
  <TranslationContext.Provider value={{ t: i18n.t, i18n }}>{children}</TranslationContext.Provider>
)

const file = (overrides: Partial<GeneratedFile> = {}): GeneratedFile => ({
  id: 'f1',
  name: '报告.txt',
  path,
  source: 'artifact',
  ...overrides,
})

const setNativeBridge = (present: boolean) => {
  const scope = window as unknown as Record<string, unknown>
  if (present) scope.__TAURI_INTERNALS__ = {}
  else {
    delete scope.__TAURI_INTERNALS__
    delete scope.__TAURI__
  }
}

/** 让 invoke 返回可手动收口的 Promise，用于模拟过期/切换竞态。 */
const deferredInvoke = () => {
  const calls: Array<{
    args: { request: { paths: string[]; resource_base_url?: string } }
    resolve: (value: unknown) => void
    reject: (reason?: unknown) => void
  }> = []
  h.invoke.mockImplementation((command: string, args: { request: { paths: string[]; resource_base_url?: string } }) => {
    if (command !== 'generated_files_inspect') return Promise.resolve(null)
    return new Promise((resolve, reject) => { calls.push({ args, resolve, reject }) })
  })
  return calls
}

const resolveInspect = (paths: string[], available = true) =>
  paths.map(path => ({ path, available }))

beforeEach(() => {
  // JSDOM 没有布局观察器；只补齐 Radix tooltip 定位所需的浏览器接口。
  vi.stubGlobal('ResizeObserver', class {
    observe() {}
    unobserve() {}
    disconnect() {}
  })
  h.invoke.mockReset()
  setNativeBridge(true)
  i18n.changeLanguage('zh-CN')
})

afterEach(() => {
  setNativeBridge(false)
  vi.unstubAllGlobals()
})

describe('生成文件卡片', () => {
  it.each([false, true])('文件名仅定位文件夹，不启动文件默认应用（compact=%s）', async compact => {
    h.invoke.mockImplementation((command: string, args: { request: { paths: string[] } }) => {
      if (command === 'generated_files_inspect') {
        return Promise.resolve(args.request.paths.map(path => ({ path, available: true, size: 2048 })))
      }
      return Promise.resolve(null)
    })
    render(wrap(<GeneratedFilesCard files={[file({ url: "/api/v1/files/report.txt" })]} resourceBaseUrl={LOOPBACK} compact={compact} />))

    expect(screen.getByText('生成文件（1）')).toBeInTheDocument()
    expect(screen.getByTestId('generated-files-card')).toHaveAttribute('aria-label', '生成文件（1）')
    await waitFor(() => expect(h.invoke).toHaveBeenCalledWith('generated_files_inspect', {
      request: { paths: [path], resource_base_url: LOOPBACK },
    }))
    expect(screen.getByText(path)).toBeInTheDocument()

    const open = screen.getByRole('button', { name: '在文件夹中显示 报告.txt' })
    await waitFor(() => expect(open).toBeEnabled())
    expect(screen.queryByText('打开所在文件夹')).not.toBeInTheDocument()
    expect(open).not.toHaveAttribute('title')
    expect(screen.queryByRole('button', { name: '打开 报告.txt 所在文件夹' })).not.toBeInTheDocument()
    fireEvent.focus(open)
    expect(await screen.findByRole('tooltip')).toHaveTextContent('打开所在文件夹')
    fireEvent.click(open)
    await waitFor(() => expect(h.invoke).toHaveBeenCalledWith('generated_file_action', {
      request: { path, resource_base_url: LOOPBACK, action: 'reveal' },
    }))

    expect(screen.queryByRole('link', { name: '打开 报告.txt' })).not.toBeInTheDocument()
    expect(h.invoke.mock.calls.filter(([command]) => command === 'generated_file_action')).toHaveLength(1)
    expect(h.invoke).not.toHaveBeenCalledWith('generated_file_action', {
      request: expect.objectContaining({ action: 'open' }),
    })

  })

  it('失效文件展示原因、禁用动作，并可重新检测恢复', async () => {
    let attempts = 0
    h.invoke.mockImplementation((command: string, args: { request: { paths: string[] } }) => {
      if (command !== 'generated_files_inspect') return Promise.resolve(null)
      attempts += 1
      return Promise.resolve(attempts === 1
        ? [{ path, available: false, reason: 'outside_scope' }]
        : args.request.paths.map(path => ({ path, available: true })))
    })
    render(wrap(<GeneratedFilesCard files={[file({ url: '/api/v1/files/report.txt' })]} resourceBaseUrl={LOOPBACK} />))

    expect(await screen.findByText('超出可访问范围')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '在文件夹中显示 报告.txt' })).toBeDisabled()
    expect(h.invoke).not.toHaveBeenCalledWith('generated_file_action', expect.anything())
    expect(screen.queryByRole('link', { name: '打开 报告.txt' })).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '重试' }))
    await waitFor(() => expect(attempts).toBe(2))
    await waitFor(() => expect(screen.queryByText('超出可访问范围')).not.toBeInTheDocument())
    await waitFor(() => expect(screen.getByRole('button', { name: '在文件夹中显示 报告.txt' })).toBeEnabled())
  })

  it('检测失败显示 role=alert 并可重试成功', async () => {
    let attempts = 0
    h.invoke.mockImplementation((command: string, args: { request: { paths: string[] } }) => {
      if (command !== 'generated_files_inspect') return Promise.resolve(null)
      attempts += 1
      return attempts === 1
        ? Promise.reject(new Error('检测超时'))
        : Promise.resolve(args.request.paths.map(path => ({ path, available: true })))
    })
    render(wrap(<GeneratedFilesCard files={[file()]} resourceBaseUrl={LOOPBACK} />))

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('检测超时')
    const retry = screen.getByRole('button', { name: '重试' })
    expect(retry.className).toContain('text-foreground')
    expect(retry.className).toContain('underline')
    fireEvent.click(retry)
    await waitFor(() => expect(attempts).toBe(2))
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument())
    await waitFor(() => expect(screen.getByRole('button', { name: '在文件夹中显示 报告.txt' })).toBeEnabled())
  })

  it('动作失败只影响触发行并可从错误重试', async () => {
    let actionAttempts = 0
    h.invoke.mockImplementation((command: string, args: { request: { paths: string[] } }) => {
      if (command === 'generated_files_inspect') {
        return Promise.resolve(args.request.paths.map(path => ({ path, available: true })))
      }
      actionAttempts += 1
      return actionAttempts === 1 ? Promise.reject(new Error('设备忙')) : Promise.resolve(null)
    })
    render(wrap(<GeneratedFilesCard files={[file()]} resourceBaseUrl={LOOPBACK} />))

    const open = screen.getByRole('button', { name: '在文件夹中显示 报告.txt' })
    await waitFor(() => expect(open).toBeEnabled())
    fireEvent.click(open)
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('设备忙')
    fireEvent.click(screen.getByRole('button', { name: '重试' }))
    await waitFor(() => expect(actionAttempts).toBe(2))
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument())
    expect(h.invoke).toHaveBeenLastCalledWith('generated_file_action', {
      request: { path, resource_base_url: LOOPBACK, action: 'reveal' },
    })
  })

  it('动作返回 missing 时行转为本地化不可用，重新检测后可再次打开', async () => {
    let inspectCount = 0
    let actionCount = 0
    h.invoke.mockImplementation((command: string, args: {
      request: { paths: string[]; path?: string }
    }) => {
      if (command === 'generated_files_inspect') {
        inspectCount += 1
        return Promise.resolve(args.request.paths.map(path => ({ path, available: true })))
      }
      actionCount += 1
      return actionCount === 1 ? Promise.reject('missing') : Promise.resolve(null)
    })
    render(wrap(<GeneratedFilesCard files={[file()]} resourceBaseUrl={LOOPBACK} />))

    const openButton = () => screen.getByRole('button', { name: '在文件夹中显示 报告.txt' })
    await waitFor(() => expect(openButton()).toBeEnabled())
    fireEvent.click(openButton())
    expect(await screen.findByText('文件不存在或已被移动')).toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(openButton()).toBeDisabled()
    expect(actionCount).toBe(1)
    expect(inspectCount).toBe(1)

    fireEvent.click(screen.getByRole('button', { name: '重试' }))
    await waitFor(() => expect(inspectCount).toBe(2))
    await waitFor(() => expect(openButton()).toBeEnabled())
    expect(screen.queryByText('文件不存在或已被移动')).not.toBeInTheDocument()
    fireEvent.click(openButton())
    await waitFor(() => expect(actionCount).toBe(2))
    expect(h.invoke).toHaveBeenLastCalledWith('generated_file_action', {
      request: { path, resource_base_url: LOOPBACK, action: 'reveal' },
    })
  })

  it('动作返回 open_failed 时显示本地化原因并继续重试动作', async () => {
    let inspectCount = 0
    let actionCount = 0
    h.invoke.mockImplementation((command: string, args: {
      request: { paths: string[]; path?: string }
    }) => {
      if (command === 'generated_files_inspect') {
        inspectCount += 1
        return Promise.resolve(args.request.paths.map(path => ({ path, available: true })))
      }
      actionCount += 1
      return actionCount === 1 ? Promise.reject('open_failed') : Promise.resolve(null)
    })
    render(wrap(<GeneratedFilesCard files={[file()]} resourceBaseUrl={LOOPBACK} />))

    const openButton = () => screen.getByRole('button', { name: '在文件夹中显示 报告.txt' })
    await waitFor(() => expect(openButton()).toBeEnabled())
    fireEvent.click(openButton())
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('打开失败')
    expect(openButton()).toBeEnabled()
    expect(inspectCount).toBe(1)

    fireEvent.click(screen.getByRole('button', { name: '重试' }))
    await waitFor(() => expect(actionCount).toBe(2))
    expect(inspectCount).toBe(1)
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument())
  })

  it.each([
    ['outside_scope', '超出可访问范围'],
    ['permission_denied', '没有权限进入该目录'],
    ['unsupported', '当前环境不支持打开本地文件'],
    ['invalid_path', '路径无效'],
    ['remote_file', '远端文件，无法在本机打开'],
    ['unauthorized', '没有权限访问该文件'],
  ])('动作返回 %s 时行转为不可用并可由重新检测恢复', async (reason, text) => {
    let inspectCount = 0
    let actionCount = 0
    h.invoke.mockImplementation((command: string, args: {
      request: { paths: string[]; path?: string }
    }) => {
      if (command === 'generated_files_inspect') {
        inspectCount += 1
        return Promise.resolve(args.request.paths.map(path => ({ path, available: true })))
      }
      actionCount += 1
      return actionCount === 1 ? Promise.reject(reason) : Promise.resolve(null)
    })
    render(wrap(<GeneratedFilesCard files={[file()]} resourceBaseUrl={LOOPBACK} />))

    const openButton = () => screen.getByRole('button', { name: '在文件夹中显示 报告.txt' })
    await waitFor(() => expect(openButton()).toBeEnabled())
    fireEvent.click(openButton())
    expect(await screen.findByText(text)).toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(openButton()).toBeDisabled()

    fireEvent.click(screen.getByRole('button', { name: '重试' }))
    await waitFor(() => expect(inspectCount).toBe(2))
    await waitFor(() => expect(openButton()).toBeEnabled())
    expect(screen.queryByText(text)).not.toBeInTheDocument()
    fireEvent.click(openButton())
    await waitFor(() => expect(actionCount).toBe(2))
  })

  it('远端基址不调用原生命令，只显示不可用原因', async () => {
    render(wrap(<GeneratedFilesCard files={[file()]} resourceBaseUrl={REMOTE} />))

    expect(await screen.findByText('远端文件，无法在本机打开')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '在文件夹中显示 报告.txt' })).toBeDisabled()
    expect(h.invoke).not.toHaveBeenCalled()
  })

  it.each([
    ['http://127.0.0.1:48123', true],
    ['http://127.0.0.2:48123', true],
    ['http://127.10.20.30:48123', true],
    ['http://localhost:48123', true],
    ['http://[::1]:48123', true],
    ['http://127.0.0.1.evil.com:48123', false],
    ['http://127.0.0.1.nip.io:48123', false],
    ['http://localhost.evil.com:48123', false],
  ])('只有真实回环基址 %s 才允许原生动作（%s）', async (baseUrl, allowed) => {
    h.invoke.mockImplementation((command: string, args: {
      request: { paths: string[] }
    }) => {
      if (command === 'generated_files_inspect') {
        return Promise.resolve(args.request.paths.map(path => ({ path, available: true })))
      }
      return Promise.resolve(null)
    })
    render(wrap(<GeneratedFilesCard files={[file()]} resourceBaseUrl={baseUrl} />))
    await act(async () => { await Promise.resolve() })

    if (allowed) {
      await waitFor(() => expect(h.invoke).toHaveBeenCalledWith('generated_files_inspect', {
        request: { paths: [path], resource_base_url: baseUrl },
      }))
      await waitFor(() => expect(screen.getByRole('button', { name: '在文件夹中显示 报告.txt' })).toBeEnabled())
    } else {
      expect(screen.getByRole('button', { name: '在文件夹中显示 报告.txt' })).toBeDisabled()
      expect(screen.getByText('远端文件，无法在本机打开')).toBeInTheDocument()
      expect(h.invoke).not.toHaveBeenCalled()
    }
  })

  it('没有原生桥接时不调用原生命令', async () => {
    setNativeBridge(false)
    render(wrap(<GeneratedFilesCard files={[file()]} resourceBaseUrl={LOOPBACK} />))

    expect(await screen.findByText('当前环境不支持打开本地文件')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '在文件夹中显示 报告.txt' })).toBeDisabled()
    expect(h.invoke).not.toHaveBeenCalled()
  })

  it('缺少资源基址时不调用原生命令', async () => {
    render(wrap(<GeneratedFilesCard files={[file()]} />))

    expect(await screen.findByText('缺少资源地址，无法打开本地文件')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '在文件夹中显示 报告.txt' })).toBeDisabled()
    expect(h.invoke).not.toHaveBeenCalled()
  })

  it('各行错误互不影响，其他行仍可操作', async () => {
    h.invoke.mockImplementation((command: string, args: {
      request: { paths: string[]; path?: string }
    }) => {
      if (command === 'generated_files_inspect') {
        return Promise.resolve(args.request.paths.map(path => ({ path, available: true })))
      }
      return args.request.path === '/tmp/out/a.txt'
        ? Promise.reject(new Error('a 打开失败'))
        : Promise.resolve(null)
    })
    render(wrap(<GeneratedFilesCard files={[
      file({ id: 'a', name: 'a.txt', path: '/tmp/out/a.txt' }),
      file({ id: 'b', name: 'b.txt', path: '/tmp/out/b.txt' }),
    ]} resourceBaseUrl={LOOPBACK} />))

    const openA = screen.getByRole('button', { name: '在文件夹中显示 a.txt' })
    const openB = screen.getByRole('button', { name: '在文件夹中显示 b.txt' })
    await waitFor(() => expect(openA).toBeEnabled())
    await waitFor(() => expect(openB).toBeEnabled())

    fireEvent.click(openA)
    expect(await screen.findByRole('alert')).toHaveTextContent('a 打开失败')
    expect(openB).toBeEnabled()

    fireEvent.click(openB)
    await waitFor(() => expect(h.invoke).toHaveBeenCalledWith('generated_file_action', {
      request: { path: '/tmp/out/b.txt', resource_base_url: LOOPBACK, action: 'reveal' },
    }))
    expect(screen.getByRole('alert')).toHaveTextContent('a 打开失败')
  })

  it('仅提供 URL 时，同源且无 userinfo 的 http 地址渲染为资源链接', async () => {
    const files = [
      file({ id: 'safe', name: 'safe.txt', path: undefined, url: `${LOOPBACK}/api/v1/files/safe.txt` }),
      file({ id: 'relative', name: 'relative.txt', path: undefined, url: '/api/v1/files/relative.txt' }),
      file({ id: 'evil', name: 'evil.txt', path: undefined, url: 'https://evil.example/evil.txt' }),
      file({ id: 'userinfo', name: 'userinfo.txt', path: undefined, url: 'http://user:pass@127.0.0.1:48123/secret.txt' }),
    ]
    render(wrap(<GeneratedFilesCard files={files} resourceBaseUrl={LOOPBACK} />))

    const safe = screen.getByRole('link', { name: '打开 safe.txt' })
    expect(safe).toHaveAttribute('href', `${LOOPBACK}/api/v1/files/safe.txt`)
    expect(safe).toHaveAttribute('target', '_blank')
    expect(safe).toHaveAttribute('rel', 'noopener noreferrer')
    expect(screen.getByRole('link', { name: '打开 relative.txt' }))
      .toHaveAttribute('href', `${LOOPBACK}/api/v1/files/relative.txt`)
    expect(screen.queryByRole('link', { name: '打开 evil.txt' })).not.toBeInTheDocument()
    expect(screen.queryByRole('link', { name: '打开 userinfo.txt' })).not.toBeInTheDocument()
    expect(screen.getAllByText('远端文件，无法在本机打开')).toHaveLength(2)
    expect(h.invoke).not.toHaveBeenCalled()
  })

  it('远端资源即使带有同名绝对路径也只提供下载链接，不定位本机目录', () => {
    render(wrap(<GeneratedFilesCard files={[file({ url: '/api/v1/files/report.txt' })]} resourceBaseUrl={REMOTE} />))
    expect(screen.getByRole('link', { name: '打开 报告.txt' }))
      .toHaveAttribute('href', `${REMOTE}/api/v1/files/report.txt`)
    expect(screen.queryByRole('button', { name: '在文件夹中显示 报告.txt' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '打开 报告.txt 所在文件夹' })).not.toBeInTheDocument()
    expect(h.invoke).not.toHaveBeenCalled()
  })

  it('compact 默认只显示 3 项，可展开与收起且不丢失总数', async () => {
    const files = Array.from({ length: 5 }, (_, index) => file({
      id: `f${index}`, name: `file-${index}.txt`, path: undefined,
      url: `/api/v1/files/file-${index}.txt`,
    }))
    render(wrap(<GeneratedFilesCard files={files} resourceBaseUrl={LOOPBACK} compact />))

    expect(screen.getByText('生成文件（5）')).toBeInTheDocument()
    expect(screen.getByText('仅显示前 3 项')).toBeInTheDocument()
    expect(screen.getAllByRole('link')).toHaveLength(3)

    const showAll = screen.getByRole('button', { name: '展开全部 5 项' })
    expect(showAll).toHaveAttribute('aria-expanded', 'false')
    fireEvent.click(showAll)
    expect(screen.getAllByRole('link')).toHaveLength(5)
    expect(screen.queryByText('仅显示前 3 项')).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '收起' }))
    expect(screen.getAllByRole('link')).toHaveLength(3)
  })

  it('长中文与空格文件名可读且不收缩溢出', async () => {
    const name = '2026 年第三季度 生成文件 汇总 报告 最终 版本 含 多个 空格.txt'
    h.invoke.mockImplementation((command: string, args: { request: { paths: string[] } }) => {
      if (command === 'generated_files_inspect') {
        return Promise.resolve(args.request.paths.map(path => ({ path, available: true })))
      }
      return Promise.resolve(null)
    })
    render(wrap(<GeneratedFilesCard
      files={[file({ id: 'long', name, path: '/tmp/out/long name.txt' })]}
      resourceBaseUrl={LOOPBACK}
    />))

    const open = screen.getByRole('button', { name: `在文件夹中显示 ${name}` })
    await waitFor(() => expect(open).toBeEnabled())
    expect(open.textContent).toBe(name)
    for (const token of ['min-w-0', 'whitespace-normal', '[overflow-wrap:anywhere]']) {
      expect(open.className).toContain(token)
    }
    expect(open.className).not.toContain('break-words')
    const secondary = screen.getByText('/tmp/out/long name.txt')
    expect(secondary.className).toContain('[overflow-wrap:anywhere]')
    expect(screen.getByText('生成文件（1）')).toBeInTheDocument()
  })

  it('检测未完成时显示 role=status，超过 64 条 path 分批请求', async () => {
    const calls = deferredInvoke()
    const files = Array.from({ length: 70 }, (_, index) => file({
      id: `f${index}`, name: `f${index}.txt`, path: `/tmp/out/f${index}.txt`,
    }))
    render(wrap(<GeneratedFilesCard files={files} resourceBaseUrl={LOOPBACK} />))

    expect((await screen.findAllByRole('status')).length).toBeGreaterThan(0)
    expect(screen.getAllByText('正在检测文件…').length).toBeGreaterThan(0)
    await waitFor(() => expect(calls).toHaveLength(2))
    expect(calls[0].args.request.paths).toHaveLength(64)
    expect(calls[1].args.request.paths).toHaveLength(6)

    await act(async () => {
      for (const call of calls) call.resolve(resolveInspect(call.args.request.paths))
    })
    await waitFor(() => expect(screen.queryAllByText('正在检测文件…')).toHaveLength(0))
  })

  it('props 切换后旧检测结果不写入新文件状态', async () => {
    const calls = deferredInvoke()
    const view = render(wrap(<GeneratedFilesCard files={[file({ id: 'a', name: 'a.txt', path: '/tmp/out/a.txt' })]} resourceBaseUrl={LOOPBACK} />))

    await waitFor(() => expect(calls).toHaveLength(1))
    expect(calls[0].args.request.paths).toEqual(['/tmp/out/a.txt'])

    view.rerender(wrap(<GeneratedFilesCard files={[file({ id: 'b', name: 'b.txt', path: '/tmp/out/b.txt' })]} resourceBaseUrl={LOOPBACK} />))
    await waitFor(() => expect(calls).toHaveLength(2))
    expect(calls[1].args.request.paths).toEqual(['/tmp/out/b.txt'])

    await act(async () => { calls[0].resolve([{ path: '/tmp/out/a.txt', available: true }]) })
    expect(screen.queryByText('/tmp/out/a.txt')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: '在文件夹中显示 b.txt' })).toBeDisabled()

    await act(async () => { calls[1].resolve([{ path: '/tmp/out/b.txt', available: true }]) })
    await waitFor(() => expect(screen.getByRole('button', { name: '在文件夹中显示 b.txt' })).toBeEnabled())
  })

  it('未授权等失效原因可读，未知 reason 不泄漏内部代码', async () => {
    h.invoke.mockImplementation((command: string) => {
      if (command !== 'generated_files_inspect') return Promise.resolve(null)
      return Promise.resolve([
        { path: '/tmp/out/a.txt', available: false, reason: 'unauthorized' },
        { path: '/tmp/out/b.txt', available: false, reason: 'some_internal_code' },
      ])
    })
    render(wrap(<GeneratedFilesCard files={[
      file({ id: 'a', name: 'a.txt', path: '/tmp/out/a.txt' }),
      file({ id: 'b', name: 'b.txt', path: '/tmp/out/b.txt' }),
    ]} resourceBaseUrl={LOOPBACK} />))

    expect(await screen.findByText('没有权限访问该文件')).toBeInTheDocument()
    expect(screen.getByText('暂时不可用')).toBeInTheDocument()
    expect(screen.queryByText(/some_internal_code/)).not.toBeInTheDocument()
  })

  it('切换文件后旧检测失败不会把错误显示到新文件', async () => {
    const calls = deferredInvoke()
    const view = render(wrap(<GeneratedFilesCard files={[file({ id: 'a', name: 'a.txt', path: '/tmp/out/a.txt' })]} resourceBaseUrl={LOOPBACK} />))

    await waitFor(() => expect(calls).toHaveLength(1))
    view.rerender(wrap(<GeneratedFilesCard files={[file({ id: 'b', name: 'b.txt', path: '/tmp/out/b.txt' })]} resourceBaseUrl={LOOPBACK} />))
    await waitFor(() => expect(calls).toHaveLength(2))

    await act(async () => { calls[0].reject(new Error('a 检测失败')) })
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: '在文件夹中显示 b.txt' })).toBeDisabled()

    await act(async () => { calls[1].resolve([{ path: '/tmp/out/b.txt', available: true }]) })
    await waitFor(() => expect(screen.getByRole('button', { name: '在文件夹中显示 b.txt' })).toBeEnabled())
  })

  it('切换文件后旧文件动作失败不会显示到其他行', async () => {
    const actionCalls: Array<{ resolve: (value: unknown) => void; reject: (reason?: unknown) => void }> = []
    h.invoke.mockImplementation((command: string, args: { request: { paths: string[] } }) => {
      if (command === 'generated_files_inspect') {
        return Promise.resolve(args.request.paths.map(path => ({ path, available: true })))
      }
      return new Promise((resolve, reject) => actionCalls.push({ resolve, reject }))
    })
    const view = render(wrap(<GeneratedFilesCard files={[
      file({ id: 'a', name: 'a.txt', path: '/tmp/out/a.txt' }),
      file({ id: 'b', name: 'b.txt', path: '/tmp/out/b.txt' }),
    ]} resourceBaseUrl={LOOPBACK} />))

    const openA = screen.getByRole('button', { name: '在文件夹中显示 a.txt' })
    await waitFor(() => expect(openA).toBeEnabled())
    fireEvent.click(openA)
    await waitFor(() => expect(actionCalls).toHaveLength(1))
    expect(screen.getByRole('status')).toHaveTextContent('正在处理文件操作…')

    view.rerender(wrap(<GeneratedFilesCard files={[
      file({ id: 'b', name: 'b.txt', path: '/tmp/out/b.txt' }),
    ]} resourceBaseUrl={LOOPBACK} />))
    await waitFor(() => expect(screen.getByRole('button', { name: '在文件夹中显示 b.txt' })).toBeEnabled())

    await act(async () => { actionCalls[0].reject(new Error('a 打开失败')) })
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: '在文件夹中显示 b.txt' })).toBeEnabled()
  })

  it('卸载后不再把检测结果写回界面', async () => {
    const calls = deferredInvoke()
    const view = render(wrap(<GeneratedFilesCard files={[file()]} resourceBaseUrl={LOOPBACK} />))
    await waitFor(() => expect(calls).toHaveLength(1))
    view.unmount()
    await act(async () => { calls[0].resolve([{ path, available: true }]) })
    expect(screen.queryByTestId('generated-files-card')).not.toBeInTheDocument()
  })

  it('英文 locale 使用同一组文案', async () => {
    i18n.changeLanguage('en')
    h.invoke.mockImplementation((command: string, args: { request: { paths: string[] } }) => {
      if (command === 'generated_files_inspect') {
        return Promise.resolve(args.request.paths.map(path => ({ path, available: true })))
      }
      return Promise.resolve(null)
    })
    render(wrap(<GeneratedFilesCard
      files={[file({ name: 'report.txt', path: '/tmp/out/report.txt' })]}
      resourceBaseUrl={LOOPBACK}
    />))

    expect(screen.getByText('Generated files (1)')).toBeInTheDocument()
    await waitFor(() => expect(screen.getByRole('button', { name: 'Show report.txt in folder' })).toBeEnabled())
    expect(screen.queryByText('Open containing folder')).not.toBeInTheDocument()
    fireEvent.focus(screen.getByRole('button', { name: 'Show report.txt in folder' }))
    expect(await screen.findByRole('tooltip')).toHaveTextContent('Open containing folder')
  })
})
