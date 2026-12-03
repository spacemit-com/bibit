/**
 * Tool results that mean "this action exists in no whitelist" carry a structured
 * code. Only that code is rewritten into a readable sentence; every other
 * payload keeps its original rendering.
 */
export function unsupportedActionDetail(output: unknown): string | undefined {
  if (typeof output !== 'string') return
  const trimmed = output.trim()
  if (!trimmed.startsWith('{')) return
  try {
    const value = JSON.parse(trimmed) as { code?: unknown; error?: unknown }
    if (!value || typeof value !== 'object' || value.code !== 'unsupported_action') return
    return typeof value.error === 'string' && value.error.trim() ? value.error.trim() : 'unsupported_action'
  } catch {
    return
  }
}
