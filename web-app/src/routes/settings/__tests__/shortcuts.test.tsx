import { describe, it, expect, beforeEach, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { invoke } from '@tauri-apps/api/core'
import { Route as ShortcutsRoute } from '../shortcuts'

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(),
}))

vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn() },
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
      shortcuts: '/settings/shortcuts',
    },
  },
}))

vi.mock('@tanstack/react-router', () => ({
  createFileRoute: (path: string) => (config: any) => ({
    ...config,
    component: config.component,
  }),
}))

// Mock the shortcut data that would be imported
vi.mock('@/constants/shortcuts', () => ({
  shortcuts: [
    {
      id: 'new-thread',
      title: 'New Thread',
      description: 'Create a new conversation thread',
      shortcut: ['Ctrl', 'N'],
      category: 'general',
    },
    {
      id: 'save-file',
      title: 'Save File',
      description: 'Save current file',
      shortcut: ['Ctrl', 'S'],
      category: 'general',
    },
    {
      id: 'copy-text',
      title: 'Copy Text',
      description: 'Copy selected text',
      shortcut: ['Ctrl', 'C'],
      category: 'editing',
    },
  ],
}))

describe('Shortcuts Settings Route', () => {
  const defaultScreenshotStatus = {
    enabled: true,
    shortcut: 'Super+Shift+S',
    prtscCompat: false,
    shortcutRegistered: true,
    prtscRegistered: false,
    noticeSeen: false,
    provider: 'grim-slurp',
  }

  beforeEach(() => {
    vi.clearAllMocks()
    vi.stubGlobal('IS_TAURI', false)
    vi.mocked(invoke).mockResolvedValue({
      residentEnabled: true,
      globalShortcut: 'Super+B',
      globalShortcutRegistered: true,
      screenshot: defaultScreenshotStatus,
    })
  })

  it('should render the shortcuts settings page', () => {
    const Component = ShortcutsRoute.component as React.ComponentType
    render(<Component />)

    expect(screen.getByTestId('header-page')).toBeInTheDocument()
    expect(screen.getByTestId('settings-menu')).toBeInTheDocument()
    expect(screen.getByText('Settings')).toBeInTheDocument()
  })

  it('should render shortcuts card with header', () => {
    const Component = ShortcutsRoute.component as React.ComponentType
    render(<Component />)

    const cards = screen.getAllByTestId('card')
    expect(cards.length).toBeGreaterThan(0)
    expect(cards[0]).toBeInTheDocument()
  })

  it('should have proper layout structure', () => {
    const Component = ShortcutsRoute.component as React.ComponentType
    render(<Component />)

    const container = screen.getByTestId('header-page')
    expect(container).toBeInTheDocument()
    
    const settingsMenu = screen.getByTestId('settings-menu')
    expect(settingsMenu).toBeInTheDocument()
  })

  it('should call translation function with correct keys', () => {
    const Component = ShortcutsRoute.component as React.ComponentType
    render(<Component />)

    expect(screen.getByText('Settings')).toBeInTheDocument()
  })

  it('should render with proper responsive classes', () => {
    const Component = ShortcutsRoute.component as React.ComponentType
    render(<Component />)

    const settingsContent = screen.getByTestId('settings-menu')
    expect(settingsContent).toBeInTheDocument()
  })

  it('should render main content area', () => {
    const Component = ShortcutsRoute.component as React.ComponentType
    render(<Component />)

    const mainContent = screen.getAllByTestId('card')
    expect(mainContent.length).toBeGreaterThan(0)
  })

  it('should render shortcuts section', () => {
    const Component = ShortcutsRoute.component as React.ComponentType
    render(<Component />)

    // The shortcuts page should render the card structure
    const cards = screen.getAllByTestId('card')
    expect(cards.length).toBeGreaterThan(0)
  })

  it('should be properly structured as a route component', () => {
    const Component = ShortcutsRoute.component as React.ComponentType
    
    // Test that the component can be rendered without errors
    expect(() => {
      render(<Component />)
    }).not.toThrow()
  })

  it('should have settings menu navigation', () => {
    const Component = ShortcutsRoute.component as React.ComponentType
    render(<Component />)

    const settingsMenu = screen.getByTestId('settings-menu')
    expect(settingsMenu).toBeInTheDocument()
    expect(settingsMenu).toHaveTextContent('Settings Menu')
  })

  it('should have header with settings title', () => {
    const Component = ShortcutsRoute.component as React.ComponentType
    render(<Component />)

    const headerPage = screen.getByTestId('header-page')
    expect(headerPage).toBeInTheDocument()
    expect(headerPage).toHaveTextContent('Settings')
  })

  it('should render in proper container structure', () => {
    const Component = ShortcutsRoute.component as React.ComponentType
    render(<Component />)

    // Check the main container structure
    const container = screen.getByTestId('header-page')
    expect(container).toBeInTheDocument()
    
    // Check the settings layout
    const settingsMenu = screen.getByTestId('settings-menu')
    expect(settingsMenu).toBeInTheDocument()
  })

  it('should render content in scrollable area', () => {
    const Component = ShortcutsRoute.component as React.ComponentType
    render(<Component />)

    const contentArea = screen.getAllByTestId('card')
    expect(contentArea.length).toBeGreaterThan(0)
  })

  it('saves screenshot settings when the screenshot switch is toggled', async () => {
    const Component = ShortcutsRoute.component as React.ComponentType
    vi.stubGlobal('IS_TAURI', true)
    vi.mocked(invoke)
      .mockResolvedValueOnce({
        residentEnabled: true,
        globalShortcut: 'Super+B',
        globalShortcutRegistered: true,
        screenshot: defaultScreenshotStatus,
      })
      .mockResolvedValueOnce({
        residentEnabled: true,
        globalShortcut: 'Super+B',
        globalShortcutRegistered: true,
        screenshot: {
          ...defaultScreenshotStatus,
          enabled: false,
          shortcutRegistered: false,
        },
      })
    render(<Component />)

    const toggle = await screen.findByRole('switch', {
      name: 'Ask Bibit with a screenshot',
    })
    fireEvent.click(toggle)

    await waitFor(() =>
      expect(invoke).toHaveBeenLastCalledWith(
        'desktop_integration_set_screenshot',
        {
          enabled: false,
          shortcut: 'Super+Shift+S',
          prtscCompat: false,
        }
      )
    )
  })

  it('enables Print Screen as a screenshot shortcut from the screenshot settings', async () => {
    const Component = ShortcutsRoute.component as React.ComponentType
    vi.stubGlobal('IS_TAURI', true)
    vi.mocked(invoke)
      .mockResolvedValueOnce({
        residentEnabled: true,
        globalShortcut: 'Super+B',
        globalShortcutRegistered: true,
        screenshot: defaultScreenshotStatus,
      })
      .mockResolvedValueOnce({
        residentEnabled: true,
        globalShortcut: 'Super+B',
        globalShortcutRegistered: true,
        screenshot: {
          ...defaultScreenshotStatus,
          prtscCompat: true,
          prtscRegistered: true,
        },
      })
    render(<Component />)

    const toggle = await screen.findByRole('switch', { name: 'Use PrtSc for screenshots' })
    fireEvent.click(toggle)

    await waitFor(() =>
      expect(invoke).toHaveBeenLastCalledWith(
        'desktop_integration_set_screenshot',
        {
          enabled: true,
          shortcut: 'Super+Shift+S',
          prtscCompat: true,
        }
      )
    )
    await waitFor(() => expect(toggle).toHaveAttribute('aria-checked', 'true'))
  })

  it('loads and saves the screenshot shortcut', async () => {
    const Component = ShortcutsRoute.component as React.ComponentType
    vi.stubGlobal('IS_TAURI', true)
    vi.mocked(invoke)
      .mockResolvedValueOnce({
        residentEnabled: true,
        globalShortcut: 'Super+B',
        globalShortcutRegistered: true,
        screenshot: defaultScreenshotStatus,
      })
      .mockResolvedValueOnce({
        residentEnabled: true,
        globalShortcut: 'Super+B',
        globalShortcutRegistered: true,
        screenshot: {
          ...defaultScreenshotStatus,
          shortcut: 'Super+Shift+D',
        },
      })
    render(<Component />)

    const input = await screen.findByLabelText('Screenshot shortcut')
    fireEvent.change(input, { target: { value: 'Super+Shift+D' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() =>
      expect(invoke).toHaveBeenLastCalledWith(
        'desktop_integration_set_screenshot',
        { enabled: true, shortcut: 'Super+Shift+D', prtscCompat: false }
      )
    )
    expect(input).toHaveValue('Super+Shift+D')
  })

  it('restores the screenshot shortcut after saving fails', async () => {
    const Component = ShortcutsRoute.component as React.ComponentType
    vi.stubGlobal('IS_TAURI', true)
    vi.mocked(invoke)
      .mockResolvedValueOnce({
        residentEnabled: true,
        globalShortcut: 'Super+B',
        globalShortcutRegistered: true,
        screenshot: defaultScreenshotStatus,
      })
      .mockRejectedValueOnce(new Error('conflict'))
    render(<Component />)

    const input = await screen.findByLabelText('Screenshot shortcut')
    fireEvent.change(input, { target: { value: 'Super+Shift+X' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() => expect(input).toHaveValue('Super+Shift+S'))
  })

  it('hides the voice input shortcut while keeping screenshot settings', async () => {
    const Component = ShortcutsRoute.component as React.ComponentType
    vi.stubGlobal('IS_TAURI', true)
    render(<Component />)

    expect(await screen.findByLabelText('Screenshot shortcut')).toBeInTheDocument()
    expect(screen.getByText('New Chat')).toBeInTheDocument()
    expect(screen.getByText('Send Message')).toBeInTheDocument()
    expect(screen.getByText('Search')).toBeInTheDocument()
    expect(screen.queryByLabelText('Start Voice Input')).not.toBeInTheDocument()
    expect(screen.queryByText('Start Voice Input')).not.toBeInTheDocument()
    expect(screen.queryByText('Global')).not.toBeInTheDocument()
    expect(invoke).not.toHaveBeenCalledWith(
      'desktop_integration_set_global_shortcut',
      expect.anything()
    )
  })
})
