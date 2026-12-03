export type FileResultEntry = {
  path: string
  name: string | null
  type: string | null
  size: number | null
  modified_at: number | null
  version: string | null
  snippet: string | null
  snippet_source: string | null
  score: number | null
  score_source: string | null
}
export type FileResults = {
  schema: 'bibit.file-results.v1'
  ok: true
  read_only: true
  device_id: string | null
  count_scope?: 'service_top_k'
  total_count: number
  truncated: boolean
  entries: FileResultEntry[]
}
export type FileReference = { device_id: string; path: string; version: string }

const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
const textFields = ['name', 'type', 'version', 'snippet', 'snippet_source', 'score_source'] as const
const numberFields = ['size', 'modified_at', 'score'] as const
const optionalText = (value: unknown) => value == null || typeof value === 'string'

// 仅解包约定的 Runtime、intent 和 MCP 信封，不递归搜索任意对象。
export function parseFileResults(value: unknown): FileResults | undefined {
  let payload = value
  try {
    for (let depth = 0; depth < 6; depth++) {
      if (typeof payload === 'string') { payload = JSON.parse(payload); continue }
      if (!object(payload) || payload.ok === false || payload.isError === true) return
      if (payload.schema === 'bibit.file-results.v1') break
      if ('file_results' in payload) { payload = payload.file_results; continue }
      if (payload.ok === true && typeof payload.message === 'string' && typeof payload.detail === 'string') {
        payload = payload.detail; continue
      }
      if (Array.isArray(payload.content) && payload.content.length === 1 && object(payload.content[0]) &&
        payload.content[0].type === 'text' && typeof payload.content[0].text === 'string') {
        payload = payload.content[0].text; continue
      }
      return
    }
    if (!object(payload) || payload.schema !== 'bibit.file-results.v1' || payload.ok !== true || payload.read_only !== true ||
      !optionalText(payload.device_id) || !Number.isSafeInteger(payload.total_count) || (payload.total_count as number) < 0 ||
      typeof payload.truncated !== 'boolean' || !Array.isArray(payload.entries) || payload.entries.length > (payload.total_count as number)) return
    const entries: FileResultEntry[] = []
    const paths = new Set<string>()
    for (const entry of payload.entries) {
      if (!object(entry) || typeof entry.path !== 'string' || !entry.path.startsWith('/') || entry.path === '/' ||
        entry.path.includes('\0') || entry.path.split('/').slice(1).some(part => !part || part === '.' || part === '..') ||
        paths.has(entry.path) || textFields.some(key => !optionalText(entry[key])) ||
        numberFields.some(key => entry[key] != null && (typeof entry[key] !== 'number' || !Number.isFinite(entry[key]) || (entry[key] as number) < 0)) ||
        (typeof entry.score === 'number' && entry.score > 1)) return
      paths.add(entry.path)
      entries.push({ path: entry.path,
        name: entry.name as string ?? null, type: entry.type as string ?? null,
        version: entry.version as string ?? null, snippet: entry.snippet as string ?? null,
        snippet_source: entry.snippet_source as string ?? null, score_source: entry.score_source as string ?? null,
        size: entry.size as number ?? null, modified_at: entry.modified_at as number ?? null, score: entry.score as number ?? null,
      })
    }
    return { schema: 'bibit.file-results.v1', ok: true, read_only: true, device_id: payload.device_id as string ?? null,
      ...(payload.count_scope === 'service_top_k' ? { count_scope: 'service_top_k' as const } : {}),
      total_count: payload.total_count as number, truncated: payload.truncated, entries }
  } catch { return undefined }
}

export const fileReference = (result: FileResults, entry: FileResultEntry): FileReference | undefined =>
  result.device_id?.trim() && entry.version?.trim()
    ? { device_id: result.device_id, path: entry.path, version: entry.version } : undefined

// 选择标识会进入 DOM 和 localStorage，不能直接持久化设备、路径或版本原值。
function opaqueHash(value: string) {
  let first = 0x811c9dc5
  let second = 0x9e3779b9
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index)
    first = Math.imul(first ^ code, 0x01000193)
    second = Math.imul(second ^ code, 0x85ebca6b)
  }
  const hex = (number: number) => (number >>> 0).toString(16).padStart(8, '0')
  return hex(first) + hex(second)
}

export const fileEntryKey = (result: FileResults, entry: FileResultEntry) =>
  `file-${opaqueHash(JSON.stringify([result.device_id, entry.path, entry.version]))}`
