import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react'
import { mockDialogAnimation, finishDialogAnimation } from '@/test/dialogAnimation'
import { Route as ExtensionsRoute } from '../extensions'

const tauri = vi.hoisted(() => ({
  invoke: vi.fn(() => new Promise(() => {})),
  open: vi.fn(),
}))

vi.mock('@tauri-apps/api/core', () => ({
  invoke: (...args: unknown[]) => tauri.invoke(...args),
}))

vi.mock('@/hooks/useServiceHub', () => ({
  useServiceHub: () => ({ dialog: () => ({ open: tauri.open }) }),
}))

// Mock dependencies
vi.mock('@/containers/SettingsMenu', () => ({
  default: () => <div data-testid="settings-menu">Settings Menu</div>,
}))

vi.mock('@/containers/HeaderPage', () => ({
  default: ({ children }: { children: React.ReactNode }) => (
    <div data-testid="header-page">{children}</div>
  ),
}))

vi.mock('@/containers/Card', () => ({
  Card: ({ header, children }: { header?: React.ReactNode; children: React.ReactNode }) => (
    <div data-testid="card">
      {header && <div data-testid="card-header">{header}</div>}
      {children}
    </div>
  ),
  CardItem: ({ title, description, actions }: { title?: string; description?: string; actions?: React.ReactNode }) => (
    <div data-testid="card-item" data-title={title}>
      {title && <div data-testid="card-item-title">{title}</div>}
      {description && <div data-testid="card-item-description">{description}</div>}
      {actions && <div data-testid="card-item-actions">{actions}</div>}
    </div>
  ),
}))

vi.mock('@/constants/routes', () => ({
  route: {
    settings: {
      extensions: '/settings/extensions',
    },
  },
}))

vi.mock('@tanstack/react-router', () => ({
  createFileRoute: (path: string) => (config: any) => ({
    ...config,
    component: config.component,
  }),
}))

describe('Extensions Settings Route', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    localStorage.clear()
    tauri.open.mockResolvedValue('/tmp/example.bibit-plugin.tgz')
    tauri.invoke.mockImplementation(() => new Promise(() => {}))
  })

  afterEach(() => vi.restoreAllMocks())

  it('should offer an enable action for a deactivated plugin', async () => {
    tauri.invoke.mockImplementation((command: string) =>
      command === 'trusted_plugin_list_active'
        ? Promise.resolve({
            plugins: [],
            rejected: [],
            lifecycle: [
              { id: 'agent-hub', version: '0.1.0', status: 'disabled' },
            ],
          })
        : new Promise(() => {})
    )

    const Component = ExtensionsRoute.component as React.ComponentType
    render(<Component />)

    fireEvent.click(await screen.findByRole('button', { name: 'Activate' }))

    await waitFor(() =>
      expect(tauri.invoke).toHaveBeenCalledWith('trusted_plugin_activate', {
        id: 'agent-hub',
        version: '0.1.0',
      })
    )
  })

  it.each([
    ['Install plugin', 'trusted_plugin_install'],
    ['Activate', 'trusted_plugin_activate'],
    ['Roll back', 'trusted_plugin_rollback'],
    ['Deactivate', 'trusted_plugin_deactivate'],
    ['Uninstall plugin', 'trusted_plugin_uninstall'],
  ])('saves the return page before restarting after %s', async (button, command) => {
    let finishOperation!: () => void
    const operation = new Promise<void>((resolve) => { finishOperation = resolve })
    tauri.invoke.mockImplementation(async (called: string) => {
      if (called === 'trusted_plugin_bundle_directory') {
        return { systemDir: '/usr/lib/bibit/plugins', homeDir: '/home/tester' }
      }
      if (called === command) await operation
      if (called === 'relaunch') {
        expect(localStorage.getItem('plugin-restart-route')).toBe('/settings/extensions')
      }
      if (called === 'trusted_plugin_list_active') return {
        plugins: [{
          id: 'agent-hub', version: '0.2.0',
          featureManifest: { display: { titleKey: 'pluginTitle', fallbackTitle: 'Agent Hub' } },
        }],
        rejected: [],
        lifecycle: [
          { id: 'other', version: '0.1.0', status: 'disabled' },
          { id: 'agent-hub', version: '0.2.0', status: 'rollback-available', previousVersion: '0.1.0' },
        ],
      }
    })
    const Component = ExtensionsRoute.component as React.ComponentType
    render(<Component />)
    fireEvent.click(await screen.findByRole('button', { name: button }))
    if (button === 'Deactivate' || button === 'Uninstall plugin') {
      const dialog = await screen.findByRole('dialog')
      const buttons = dialog.querySelectorAll('button')
      const confirm = Array.from(buttons).find((item) => item.textContent === (button === 'Deactivate' ? 'Deactivate' : 'Uninstall'))!
      fireEvent.click(confirm)
    }
    await waitFor(() => expect(tauri.invoke).toHaveBeenCalledWith(command, expect.anything()))
    expect(tauri.invoke).not.toHaveBeenCalledWith('relaunch')
    expect(localStorage.getItem('plugin-restart-route')).toBeNull()
    finishOperation()
    await waitFor(() => expect(tauri.invoke).toHaveBeenCalledWith('relaunch'))
    expect(localStorage.getItem('plugin-restart-route')).toBe('/settings/extensions')
    expect(tauri.invoke.mock.calls.findIndex(([name]) => name === command))
      .toBeLessThan(tauri.invoke.mock.calls.findIndex(([name]) => name === 'relaunch'))
  })

  it('does not leave a return request when restarting fails', async () => {
    tauri.invoke.mockImplementation((command: string) => {
      if (command === 'relaunch') return Promise.reject(new Error('restart failed'))
      return Promise.resolve(command === 'trusted_plugin_list_active' ? { plugins: [], rejected: [], lifecycle: [] } : undefined)
    })
    const Component = ExtensionsRoute.component as React.ComponentType
    render(<Component />)
    fireEvent.click(screen.getByRole('button', { name: 'Install plugin' }))
    await waitFor(() => expect(tauri.invoke).toHaveBeenCalledWith('relaunch'))
    await waitFor(() => expect(localStorage.getItem('plugin-restart-route')).toBeNull())
  })

  it('does not request a restart when plugin installation fails', async () => {
    tauri.invoke.mockImplementation((command: string) => {
      if (command === 'trusted_plugin_install') return Promise.reject(new Error('invalid signature'))
      return Promise.resolve({ plugins: [], rejected: [], lifecycle: [] })
    })
    const Component = ExtensionsRoute.component as React.ComponentType
    render(<Component />)
    fireEvent.click(screen.getByRole('button', { name: 'Install plugin' }))
    await waitFor(() => expect(tauri.invoke).toHaveBeenCalledWith('trusted_plugin_install', expect.anything()))
    expect(tauri.invoke).not.toHaveBeenCalledWith('relaunch')
    expect(localStorage.getItem('plugin-restart-route')).toBeNull()
  })

  const mockBundleDirectory = (
    location: { systemDir: string | null; rememberedDir?: string | null; homeDir: string | null }
  ) => {
    tauri.invoke.mockImplementation((command: string) => {
      if (command === 'trusted_plugin_bundle_directory') return Promise.resolve(location)
      if (command === 'trusted_plugin_list_active') {
        return Promise.resolve({ plugins: [], rejected: [], lifecycle: [] })
      }
      return Promise.resolve(undefined)
    })
  }

  const clickInstall = async () => {
    const Component = ExtensionsRoute.component as React.ComponentType
    render(<Component />)
    fireEvent.click(await screen.findByRole('button', { name: 'Install plugin' }))
    await waitFor(() => expect(tauri.open).toHaveBeenCalled())
  }

  it('opens the plugin bundle picker in the system plugin directory', async () => {
    localStorage.setItem('plugin-bundle-directory', '/home/tester/Downloads')
    mockBundleDirectory({
      systemDir: '/usr/lib/bibit/plugins',
      rememberedDir: '/home/tester/Downloads',
      homeDir: '/home/tester',
    })

    await clickInstall()

    expect(tauri.open).toHaveBeenCalledWith(
      expect.objectContaining({ defaultPath: '/usr/lib/bibit/plugins' })
    )
  })

  it('falls back to the last picked bundle directory when the system directory is missing', async () => {
    localStorage.setItem('plugin-bundle-directory', '/home/tester/Downloads')
    mockBundleDirectory({ systemDir: null, rememberedDir: '/home/tester/Downloads', homeDir: '/home/tester' })

    await clickInstall()

    expect(tauri.invoke).toHaveBeenCalledWith('trusted_plugin_bundle_directory', {
      rememberedDir: '/home/tester/Downloads',
    })
    expect(tauri.open).toHaveBeenCalledWith(
      expect.objectContaining({ defaultPath: '/home/tester/Downloads' })
    )
  })

  it('falls back to the home directory when no bundle directory was picked before', async () => {
    mockBundleDirectory({ systemDir: null, homeDir: '/home/tester' })

    await clickInstall()

    expect(tauri.open).toHaveBeenCalledWith(
      expect.objectContaining({ defaultPath: '/home/tester' })
    )
  })

  it('ignores a remembered directory that the host reports as missing', async () => {
    localStorage.setItem('plugin-bundle-directory', '/deleted/directory')
    mockBundleDirectory({ systemDir: null, rememberedDir: null, homeDir: '/home/tester' })

    await clickInstall()

    expect(tauri.open).toHaveBeenCalledWith(
      expect.objectContaining({ defaultPath: '/home/tester' })
    )
  })

  it('opens the picker using the remembered directory if resolving paths fails', async () => {
    localStorage.setItem('plugin-bundle-directory', '/home/tester/Downloads')
    tauri.open.mockResolvedValue(null)
    tauri.invoke.mockImplementation((command: string) => {
      if (command === 'trusted_plugin_bundle_directory') {
        return Promise.reject(new Error('path resolution failed'))
      }
      return Promise.resolve({ plugins: [], rejected: [], lifecycle: [] })
    })

    await clickInstall()

    expect(tauri.open).toHaveBeenCalledWith(
      expect.objectContaining({ defaultPath: '/home/tester/Downloads' })
    )
  })

  it('cancels picking without installing, restarting, or changing the remembered directory', async () => {
    localStorage.setItem('plugin-bundle-directory', '/home/tester/Downloads')
    tauri.open.mockResolvedValue(null)
    mockBundleDirectory({ systemDir: '/usr/lib/bibit/plugins', homeDir: '/home/tester' })

    await clickInstall()

    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Install plugin' })).toBeEnabled()
    )
    expect(tauri.invoke).not.toHaveBeenCalledWith('trusted_plugin_install', expect.anything())
    expect(tauri.invoke).not.toHaveBeenCalledWith('relaunch')
    expect(localStorage.getItem('plugin-bundle-directory')).toBe('/home/tester/Downloads')
  })

  it('disables installation while the default directory is being resolved', async () => {
    let finishResolution!: (location: { systemDir: string }) => void
    tauri.invoke.mockImplementation((command: string) => {
      if (command === 'trusted_plugin_bundle_directory') {
        return new Promise((resolve) => { finishResolution = resolve })
      }
      return Promise.resolve({ plugins: [], rejected: [], lifecycle: [] })
    })
    tauri.open.mockResolvedValue(null)
    const Component = ExtensionsRoute.component as React.ComponentType
    render(<Component />)
    const button = screen.getByRole('button', { name: 'Install plugin' })

    fireEvent.click(button)
    expect(button).toBeDisabled()
    expect(tauri.open).not.toHaveBeenCalled()
    fireEvent.click(button)
    expect(tauri.invoke.mock.calls.filter(([name]) => name === 'trusted_plugin_bundle_directory')).toHaveLength(1)
    finishResolution({ systemDir: '/usr/lib/bibit/plugins' })
    await waitFor(() => expect(button).toBeEnabled())
    expect(tauri.open).toHaveBeenCalledTimes(1)
  })

  it('remembers the picked bundle directory for the next install', async () => {
    tauri.open.mockResolvedValue('/home/tester/Downloads/bibit/agent-hub.bibit-plugin.tgz')
    mockBundleDirectory({ systemDir: null, homeDir: '/home/tester' })

    await clickInstall()

    await waitFor(() =>
      expect(localStorage.getItem('plugin-bundle-directory')).toBe(
        '/home/tester/Downloads/bibit'
      )
    )
  })

  it('should render the extensions settings page', () => {
    const Component = ExtensionsRoute.component as React.ComponentType
    render(<Component />)

    expect(screen.getByTestId('header-page')).toBeInTheDocument()
    expect(screen.getByTestId('settings-menu')).toBeInTheDocument()
    expect(screen.getByText('Settings')).toBeInTheDocument()
  })

  it('should render only the trusted plugins card', () => {
    const Component = ExtensionsRoute.component as React.ComponentType
    render(<Component />)

    expect(screen.getAllByTestId('card')).toHaveLength(1)
    expect(screen.getByText('Trusted plugins')).toBeInTheDocument()
    expect(screen.getByText('Install plugin')).toBeInTheDocument()
  })

  it('should not list built-in extensions anymore', () => {
    const Component = ExtensionsRoute.component as React.ComponentType
    render(<Component />)

    // The bundled-extension card rendered labels through these namespaces; the
    // catalogue is gone with its strings, so a reintroduced card would surface
    // raw keys here.
    expect(document.body.textContent).not.toMatch(
      /extensionNames|extensionDescriptions/
    )
  })

  it('should have proper layout structure', () => {
    const Component = ExtensionsRoute.component as React.ComponentType
    render(<Component />)

    const headerPage = screen.getByTestId('header-page')
    expect(headerPage).toBeInTheDocument()
    
    const settingsMenu = screen.getByTestId('settings-menu')
    expect(settingsMenu).toBeInTheDocument()
  })

  it('should call translation function with correct keys', () => {
    const Component = ExtensionsRoute.component as React.ComponentType
    render(<Component />)

    // Test that translations are rendered
    expect(screen.getByText('Settings')).toBeInTheDocument()
    expect(screen.getByText('Trusted plugins')).toBeInTheDocument()
  })

  it('should render with proper responsive classes', () => {
    const Component = ExtensionsRoute.component as React.ComponentType
    render(<Component />)

    const settingsContent = screen.getByTestId('settings-menu').nextElementSibling
    expect(settingsContent).toHaveClass('p-4', 'pt-0', 'w-full', 'overflow-y-auto')
  })

  const mockActivePlugin = () => {
    tauri.invoke.mockImplementation((command: string) =>
      command === 'trusted_plugin_list_active'
        ? Promise.resolve({
            plugins: [
              {
                id: 'agent-hub',
                version: '0.1.0',
                featureManifest: {
                  display: { titleKey: 'pluginTitle', fallbackTitle: 'Agent Hub' },
                },
              },
            ],
            rejected: [],
            lifecycle: [],
          })
        : new Promise(() => {})
    )
  }

  it.each(['Cancel', 'Close', 'Escape'])(
    'keeps the uninstall content throughout closing via %s',
    async (method) => {
      mockActivePlugin()
      mockDialogAnimation()
      const Component = ExtensionsRoute.component as React.ComponentType
      render(<Component />)
      fireEvent.click(await screen.findByRole('button', { name: 'Uninstall plugin' }))
      const dialog = screen.getByRole('dialog')
      const content = dialog.textContent

      if (method === 'Escape') fireEvent.keyDown(dialog, { key: 'Escape' })
      else fireEvent.click(within(dialog).getByRole('button', { name: method }))

      expect(dialog).toHaveAttribute('data-state', 'closed')
      expect(dialog).toBeInTheDocument()
      expect(dialog.textContent).toBe(content)
      expect(tauri.invoke.mock.calls.map(([command]) => command)).toEqual([
        'trusted_plugin_list_active',
      ])
      finishDialogAnimation(dialog)
      expect(dialog).not.toBeInTheDocument()

      fireEvent.click(screen.getByRole('button', { name: 'Deactivate' }))
      expect(screen.getByRole('heading', { name: 'Deactivate plugin' })).toBeInTheDocument()
      expect(screen.getByText(/Agent Hub v0\.1\.0/, { selector: 'p' })).toBeInTheDocument()
    }
  )

  it('retains uninstall content after confirmation and executes only that action once', async () => {
    mockActivePlugin()
    mockDialogAnimation()
    const Component = ExtensionsRoute.component as React.ComponentType
    render(<Component />)
    fireEvent.click(await screen.findByRole('button', { name: 'Uninstall plugin' }))
    const dialog = screen.getByRole('dialog')
    const content = dialog.textContent

    fireEvent.click(within(dialog).getByRole('button', { name: 'Uninstall' }))

    expect(dialog).toHaveAttribute('data-state', 'closed')
    expect(dialog.textContent).toBe(content)
    expect(tauri.invoke).toHaveBeenCalledWith('trusted_plugin_uninstall', { id: 'agent-hub' })
    expect(tauri.invoke).toHaveBeenCalledTimes(2)
    finishDialogAnimation(dialog)
    expect(dialog).not.toBeInTheDocument()
  })

  it('should confirm before uninstalling a plugin', async () => {
    mockActivePlugin()

    const Component = ExtensionsRoute.component as React.ComponentType
    render(<Component />)

    fireEvent.click(
      await screen.findByRole('button', { name: 'Uninstall plugin' })
    )
    expect(
      await screen.findByRole('heading', { name: 'Uninstall plugin' })
    ).toBeInTheDocument()
    expect(
      screen.getByText(/Agent Hub v0\.1\.0/, { selector: 'p' })
    ).toBeInTheDocument()
    expect(tauri.invoke).not.toHaveBeenCalledWith('trusted_plugin_uninstall', {
      id: 'agent-hub',
    })

    fireEvent.click(screen.getByRole('button', { name: 'Uninstall' }))

    await waitFor(() =>
      expect(tauri.invoke).toHaveBeenCalledWith('trusted_plugin_uninstall', {
        id: 'agent-hub',
      })
    )
  })

  it('should leave the plugin untouched when a lifecycle action is cancelled', async () => {
    mockActivePlugin()

    const Component = ExtensionsRoute.component as React.ComponentType
    render(<Component />)

    fireEvent.click(await screen.findByRole('button', { name: 'Deactivate' }))
    expect(
      await screen.findByRole('heading', { name: 'Deactivate plugin' })
    ).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))

    await waitFor(() =>
      expect(
        screen.queryByRole('heading', { name: 'Deactivate plugin' })
      ).not.toBeInTheDocument()
    )
    expect(tauri.invoke).not.toHaveBeenCalledWith('trusted_plugin_deactivate', {
      id: 'agent-hub',
    })
  })
})
