import { act, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import '@testing-library/jest-dom'

const surfaceApi = vi.hoisted(() => ({ surface: 'voice-overlay' }))
vi.mock('@/lib/window-surface', () => ({
  currentWindowSurface: () => surfaceApi.surface,
  VOICE_OVERLAY_CANCEL_EVENT: 'voice-overlay-interaction-cancelled',
}))
vi.mock('@/hooks/use-mobile', () => ({ useIsMobile: () => false }))
vi.mock('@/hooks/useAppState', () => ({
  useAppState: (selector: (state: { tools: unknown[] }) => unknown) => selector({ tools: [] }),
}))
vi.mock('@/hooks/useToolAvailable', () => ({
  useToolAvailable: () => ({
    isToolDisabled: () => false,
    setToolDisabled: vi.fn(),
    getDisabledTools: () => [],
  }),
}))
vi.mock('@/i18n/react-i18next-compat', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}))

import DropdownToolsAvailable from '../DropdownToolsAvailable'

describe('DropdownToolsAvailable overlay lifecycle', () => {
  it('closes its portal when the voice overlay is hidden', async () => {
    const user = userEvent.setup()
    render(
      <DropdownToolsAvailable>
        {(isOpen) => <button type="button">{isOpen ? 'Tools open' : 'Tools closed'}</button>}
      </DropdownToolsAvailable>
    )

    await user.click(screen.getByRole('button', { name: 'Tools closed' }))
    expect(await screen.findByRole('menu')).toBeInTheDocument()

    act(() => window.dispatchEvent(new Event('voice-overlay-interaction-cancelled')))

    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Tools closed' })).toBeInTheDocument()
  })
})
