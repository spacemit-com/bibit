import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import type { ReactElement } from 'react'

const h = vi.hoisted(() => ({
  surface: 'main' as 'main' | 'voice-ball' | 'voice-overlay',
  voiceBall: vi.fn(() => null),
  ensureLocalesLoaded: vi.fn(async () => {
    h.order.push('locales')
  }),
  order: [] as string[],
  preloadLocales: vi.fn(async (_entries: unknown) => {}),
  activeEntries: [],
  readyHandlers: [] as Array<() => void>,
  invoke: vi.fn().mockResolvedValue(undefined),
  createRouter: vi.fn().mockReturnValue('mocked-router'),
}))

// Mock ReactDOM
const mockRender = vi.fn((_element: unknown) => {
  h.order.push('render')
})
const mockCreateRoot = vi.fn().mockReturnValue({ render: mockRender })

vi.mock('react-dom/client', () => ({
  default: {
    createRoot: mockCreateRoot,
  },
  createRoot: mockCreateRoot,
}))

// Mock router
vi.mock('@tanstack/react-router', () => ({
  RouterProvider: ({ router }: { router: any }) => `<RouterProvider router={router} />`,
  createRouter: h.createRouter,
  createRootRoute: vi.fn(),
}))

vi.mock('@tauri-apps/api/core', () => ({ invoke: h.invoke }))

vi.mock('@tauri-apps/api/window', () => ({
  getCurrentWindow: () => ({ label: 'main' }),
}))
vi.mock('@tauri-apps/api/webviewWindow', () => ({
  getCurrentWebviewWindow: () => ({ label: 'main' }),
}))
vi.mock('@tauri-apps/api/event', () => ({
  once: async (_event: string, handler: () => void) => {
    h.readyHandlers.push(handler)
    return () => {}
  },
}))

vi.mock('@/lib/window-surface', () => ({
  currentWindowSurface: () => h.surface,
}))
vi.mock('@/components/VoiceBall', () => ({ VoiceBall: h.voiceBall }))
vi.mock('../features/host/trustedPluginLoader', () => ({
  loadTrustedPluginEntries: vi.fn().mockResolvedValue([]),
}))
vi.mock('@/features/activeFeatureRegistry', () => ({
  bootstrapStaticFeatureRegistry: vi.fn().mockResolvedValue(undefined),
  setRuntimeFeatureRegistry: vi.fn(),
}))
vi.mock('@/features/host-api', () => ({
  loadRuntimeFeatureCapabilityGrants: vi.fn().mockResolvedValue(undefined),
}))
vi.mock('@/services/app/console-logger', () => ({ installConsoleLogForwarding: vi.fn() }))
vi.mock('@/features/activeFeatureRegistry', () => ({
  bootstrapStaticFeatureRegistry: async () => {},
  setRuntimeFeatureRegistry: vi.fn(),
  activeFeatureRegistry: h.activeEntries,
}))
vi.mock('@/features/host/preloadFeatureNavigationLocales', () => ({ preloadFeatureNavigationLocales: h.preloadLocales }))

// Dynamically-imported modules (kept out of the static boot graph)
vi.mock('../routeTree.gen', () => ({
  routeTree: 'mocked-route-tree',
}))
vi.mock('../index.css', () => ({}))
vi.mock('../i18n', () => ({ ensureLocalesLoaded: h.ensureLocalesLoaded }))

describe('main.tsx', () => {
  let mockGetElementById: any
  let mockRootElement: any

  beforeEach(() => {
    mockRootElement = {
      innerHTML: '',
    }
    mockGetElementById = vi.fn().mockReturnValue(mockRootElement)
    Object.defineProperty(document, 'getElementById', {
      value: mockGetElementById,
      writable: true,
    })

    vi.clearAllMocks()
    h.preloadLocales.mockResolvedValue(undefined)
    h.readyHandlers = []
    h.order = []
    h.surface = 'main'
    localStorage.clear()
    window.history.replaceState(null, '', '/')
    document.body.classList.remove('loaded')
    document.body.classList.remove('bibit-voice-surface')
    document.documentElement.classList.remove('bibit-voice-surface')
  })

  afterEach(() => {
    document.oncontextmenu = null
    vi.resetModules()
  })

  it('restores the extensions page and opens the main window only after app-ready', async () => {
    localStorage.setItem('plugin-restart-route', '/settings/extensions')
    await import('../main')
    await vi.waitFor(() => expect(mockRender).toHaveBeenCalledOnce())
    expect(window.location.pathname).toBe('/settings/extensions')
    expect(localStorage.getItem('plugin-restart-route')).toBeNull()
    expect(h.invoke).not.toHaveBeenCalledWith('open_main_window')
    h.readyHandlers[0]()
    await vi.waitFor(() => expect(h.invoke).toHaveBeenCalledWith('open_main_window'))
  })

  it('keeps ordinary background startup hidden without a restart request', async () => {
    await import('../main')
    await vi.waitFor(() => expect(mockRender).toHaveBeenCalledOnce())
    h.readyHandlers[0]()
    await vi.waitFor(() => expect(h.preloadLocales).toHaveBeenCalled())
    expect(h.invoke).not.toHaveBeenCalledWith('open_main_window')
    expect(window.location.pathname).toBe('/')
  })

  it('does not let voice-overlay consume the main-window restart request', async () => {
    h.surface = 'voice-overlay'
    localStorage.setItem('plugin-restart-route', '/settings/extensions')
    await import('../main')
    await vi.waitFor(() => expect(mockRender).toHaveBeenCalledOnce())
    expect(localStorage.getItem('plugin-restart-route')).toBe('/settings/extensions')
    expect(window.location.pathname).toBe('/')
    expect(h.invoke).not.toHaveBeenCalledWith('open_main_window')
  })

  it('does not let the voice-ball surface consume the main-window restart request', async () => {
    h.surface = 'voice-ball'
    localStorage.setItem('plugin-restart-route', '/settings/extensions')
    await import('../main')
    await vi.waitFor(() => expect(mockRender).toHaveBeenCalledOnce())
    // 悬浮球窗面恢复渲染，但同样不能消费主窗口的重启目的地。
    expect(localStorage.getItem('plugin-restart-route')).toBe('/settings/extensions')
    expect(window.location.pathname).toBe('/')
    expect(h.invoke).not.toHaveBeenCalledWith('open_main_window')
  })

  it('consumes the return request only once across subsequent boots', async () => {
    localStorage.setItem('plugin-restart-route', '/settings/extensions')
    await import('../main')
    await vi.waitFor(() => expect(mockRender).toHaveBeenCalledOnce())
    h.readyHandlers[0]()
    await vi.waitFor(() => expect(h.invoke).toHaveBeenCalledWith('open_main_window'))

    vi.resetModules()
    h.invoke.mockClear()
    h.readyHandlers = []
    window.history.replaceState(null, '', '/')
    await import('../main')
    await vi.waitFor(() => expect(mockRender).toHaveBeenCalledTimes(2))
    h.readyHandlers[0]()
    await vi.waitFor(() => expect(h.preloadLocales).toHaveBeenCalledTimes(2))
    expect(h.invoke).not.toHaveBeenCalledWith('open_main_window')
    expect(window.location.pathname).toBe('/')
  })

  it('discards an invalid restart destination without opening a window', async () => {
    localStorage.setItem('plugin-restart-route', 'https://example.com')
    await import('../main')
    await vi.waitFor(() => expect(mockRender).toHaveBeenCalledOnce())
    h.readyHandlers[0]()
    await vi.waitFor(() => expect(h.preloadLocales).toHaveBeenCalled())
    expect(window.location.pathname).toBe('/')
    expect(localStorage.getItem('plugin-restart-route')).toBeNull()
    expect(h.invoke).not.toHaveBeenCalledWith('open_main_window')
  })

  it('renders the app shell on boot', async () => {
    await import('../main')

    await vi.waitFor(() => expect(mockRender).toHaveBeenCalled())
    expect(mockCreateRoot).toHaveBeenCalledWith(mockRootElement)
  })

  it('preloads navigation locales only after the window is ready', async () => {
    await import('../main')
    await vi.waitFor(() => expect(mockRender).toHaveBeenCalledOnce())

    // The plugin bundles must not compete with the first render for the main
    // thread, so nothing is imported until ExtensionProvider emits app-ready.
    expect(h.readyHandlers).toHaveLength(1)
    expect(h.preloadLocales).not.toHaveBeenCalled()

    h.readyHandlers[0]()

    await vi.waitFor(() => expect(h.preloadLocales).toHaveBeenCalledWith(h.activeEntries))
  })

  it('mounts the keyboard-only ball on the voice-ball surface without the app shell', async () => {
    h.surface = 'voice-ball'

    await import('../main')

    // 悬浮球窗面恢复：单独加载语言包并挂载键盘版球，不启动主窗口那套路由/扩展/桥。
    await vi.waitFor(() => expect(mockRender).toHaveBeenCalledOnce())
    const tree = mockRender.mock.calls[0][0] as ReactElement<{ children: ReactElement }>
    const ball = tree.props.children
    expect(ball.type).toBe(h.voiceBall)
    expect(ball.props).toEqual({ keyboardOnly: true })
    expect(h.ensureLocalesLoaded).toHaveBeenCalledOnce()
    // 语言包先就绪再挂球，避免 tooltip/aria-label 退回 i18n key。
    expect(h.order).toEqual(['locales', 'render'])
    expect(mockCreateRoot).toHaveBeenCalledWith(mockRootElement)
    expect(h.createRouter).not.toHaveBeenCalled()
    expect(h.preloadLocales).not.toHaveBeenCalled()
    // 仍是透明 voice surface，球是键盘快速对话的入口。
    expect(document.documentElement).toHaveClass('bibit-voice-surface')
    expect(document.body).toHaveClass('bibit-voice-surface')
    expect(document.body).toHaveClass('loaded')
  })

  it.each([
    ['voice-ball', true],
    ['voice-overlay', false],
    ['main', false],
  ] as const)('cancels the default context menu on %s only when expected', async (surface, expected) => {
    h.surface = surface
    await import('../main')
    await vi.waitFor(() => expect(mockRender).toHaveBeenCalledOnce())

    const event = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2 })
    document.body.dispatchEvent(event)
    expect(event.defaultPrevented).toBe(expected)
  })

  it('boots the quick-chat voice-overlay surface without the voice ball', async () => {
    h.surface = 'voice-overlay'

    await import('../main')

    // 快捷对话浮窗继续走正常路由/语言包启动，只是不再有悬浮球。
    await vi.waitFor(() => expect(mockRender).toHaveBeenCalledOnce())
    const tree = mockRender.mock.calls[0][0] as ReactElement<{ children: ReactElement }>
    expect(tree.props.children.type).not.toBe(h.voiceBall)
    expect(h.ensureLocalesLoaded).toHaveBeenCalled()
    expect(h.voiceBall).not.toHaveBeenCalled()
  })

  it('should not render app when root element already has content', async () => {
    mockRootElement.innerHTML = '<div>existing content</div>'

    await import('../main')

    await vi.waitFor(() => expect(mockGetElementById).toHaveBeenCalledWith('root'))
    expect(mockCreateRoot).not.toHaveBeenCalled()
    expect(mockRender).not.toHaveBeenCalled()
  })

  it('does not render when root element is missing', async () => {
    mockGetElementById.mockReturnValue(null)

    await import('../main')

    await vi.waitFor(() => expect(mockGetElementById).toHaveBeenCalledWith('root'))
    expect(mockRender).not.toHaveBeenCalled()
  })
})
