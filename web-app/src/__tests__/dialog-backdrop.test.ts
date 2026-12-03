import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'

it('clips the portaled dialog backdrop only for a non-maximized main window', () => {
  const css = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), '../index.css'), 'utf8')
  const overlayRules = [...css.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]+\[data-slot="dialog-overlay"\])\s*\{([^{}]+)\}/g)]
  expect(overlayRules).toHaveLength(1)
  expect(overlayRules[0][1].trim()).toBe(
    'body:has([data-window-surface-shell="main"][data-maximized="false"]) [data-slot="dialog-overlay"]'
  )
  expect(overlayRules[0][2]).toContain('clip-path: inset(0 round var(--radius-2xl))')
})
