import { fireEvent } from '@testing-library/react'
import { vi } from 'vitest'

// jsdom has no CSS animations; keep the real Radix Presence exit lifecycle.
export function mockDialogAnimation() {
  const getComputedStyle = window.getComputedStyle.bind(window)
  vi.spyOn(window, 'getComputedStyle').mockImplementation((element) => {
    const style = getComputedStyle(element)
    if (element.getAttribute('data-slot') !== 'dialog-content') return style
    return new Proxy(style, {
      get(target, property) {
        if (property === 'animationName') {
          return element.getAttribute('data-state') === 'closed'
            ? 'dialog-out'
            : 'dialog-in'
        }
        return Reflect.get(target, property)
      },
    })
  })
}

export function finishDialogAnimation(dialog: HTMLElement) {
  const event = new Event('animationend', { bubbles: true })
  Object.defineProperty(event, 'animationName', { value: 'dialog-out' })
  fireEvent(dialog, event)
}
