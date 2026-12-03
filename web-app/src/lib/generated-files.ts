import { unified } from 'unified'
import remarkParse from 'remark-parse'
import remarkGfm from 'remark-gfm'
import type { SessionMessage } from './runtime-session-projection'

export type GeneratedFile = {
  id: string
  name: string
  path?: string
  url?: string
  source: 'artifact' | 'tool' | 'answer'
}

const parser = unified().use(remarkParse).use(remarkGfm)
// Only the free-prose heuristic needs a suffix to distinguish files from directories.
const FILE_SUFFIX = /\.[\p{L}\p{N}_-]+$/u
const BARE_PATH = /(?:^|[\s：:（(“"'=])((?:file:\/\/(?:localhost)?\/|\/|~\/)[^\n\r<>`"“”‘’|]*?\.[\p{L}\p{N}_-]+)(?=$|[\s，。；;：:）)\]!?]|\.(?:\s|$))/giu
const MAX_FILES = 32
const MAX_TEXT = 256 * 1024
const MAX_PATH = 4096
const NON_OUTPUT = /(?:例如|示例(?:路径|[：:])|输入文件|源文件|参考文件|未生成|无法生成|没有生成|不存在|未创建|尚未创建|\b(?:for example|input file|source file|reference file|not created|does not exist)\b)/i
const CLAUSE_BREAK = /[。！？；;!?\n]|\.\s+/u
const WRITE_TOOL = /^(?:write|write_file|write_text_file|create_file|save_file|edit|edit_file|patch_file)$/
const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
const text = (value: unknown) => typeof value === 'string' ? value : ''

/** A Runtime URL never grants access to a similarly named file on this machine. */
export function generatedResourceUrl(value: string, baseUrl?: string): string | undefined {
  if (!value || !baseUrl || /^file:/i.test(value)
    || (value.startsWith('/') && !value.startsWith('/api/v1/'))) return undefined
  try {
    const base = new URL(baseUrl)
    const url = new URL(value, base)
    if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password
      || !['http:', 'https:'].includes(url.protocol) || url.origin !== base.origin
      || url.username || url.password) return undefined
    return url.href
  } catch { return undefined }
}

export function generatedLocalPath(raw: string): string | undefined {
  let path = raw.trim()
  if (/^file:/i.test(path)) {
    try {
      const url = new URL(path)
      if (url.hostname && url.hostname !== 'localhost') return undefined
      if (url.search || url.hash || url.username || url.password) return undefined
      // Validate the original path before the URL parser normalizes dot segments.
      const encodedPath = /^file:\/\/(?:localhost)?(\/[^?#]*)$/i.exec(path)?.[1]
      if (!encodedPath) return undefined
      path = decodeURIComponent(encodedPath)
    } catch { return undefined }
  }
  // Relative paths and ~/ need an authoritative Runtime working directory/home.
  if (!path.startsWith('/') || path.length > MAX_PATH
    || Array.from(path).some(character => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127)
    || path.slice(1).split('/').some(part => !part || part === '..' || part === '.')) return undefined
  return path
}

function basename(value: string): string {
  try { return decodeURIComponent(value.split('/').at(-1) || value) } catch { return value.split('/').at(-1) || value }
}

function parseObject(value: unknown): Record<string, unknown> {
  if (typeof value !== 'string') return object(value)
  if (value.length > MAX_TEXT) return {}
  try { return object(JSON.parse(value)) } catch { return {} }
}

/** Completion alone does not prove that a write succeeded. */
function toolOutcome(value: unknown): 'success' | 'failure' | 'unknown' {
  const result = parseObject(value)
  const snippets = [typeof value === 'string' ? value.slice(0, MAX_TEXT) : '', text(result.text), text(result.message)]
  if (Array.isArray(result.content)) {
    for (const block of result.content.slice(0, 64)) snippets.push(text(object(block).text).slice(0, MAX_TEXT))
  }
  if (result.ok === false || result.success === false || result.isError === true || result.is_error === true || result.error
    || ['failed', 'failure', 'error', 'rejected', 'cancelled'].includes(text(result.status))
    || snippets.some(value => /^\s*(?:error\b|eacces\b|eperm\b|enoent\b|exception\b|traceback\b|(?:permission|access) denied\b|failed\b|failure\b|could not\b|unable to\b|cancelled\b|rejected\b|(?:工具)?失败|错误|拒绝)/i.test(value))) return 'failure'
  // Runtime write_file reports the actual destination and byte count without an ok envelope.
  const wroteFile = typeof result.bytes_written === 'number' && Number.isSafeInteger(result.bytes_written)
    && result.bytes_written >= 0 && generatedLocalPath(text(result.resolved_path)) !== undefined
  if (wroteFile || result.ok === true || result.success === true || ['success', 'succeeded'].includes(text(result.status))
    || snippets.some(value => /^\s*(?:ok|success(?:ful(?:ly)?)?|written|saved|created|updated|done)\b|^\s*file\b.*\b(?:written|saved|created|updated|successfully)\b|^(?:已|成功)(?:写入|写出|保存|创建|生成|修改|更新)/i.test(value))) return 'success'
  return 'unknown'
}

type MarkdownNode = {
  type: string
  value?: string
  url?: string
  identifier?: string
  children?: MarkdownNode[]
  position?: { start: { offset?: number }; end: { offset?: number } }
}

/** Pure, bounded projection: replaying the same history produces the same list. */
export function collectGeneratedFiles(message: Pick<SessionMessage, 'role' | 'status' | 'content' | 'artifacts' | 'turn'>, baseUrl?: string): GeneratedFile[] {
  if (message.role !== 'assistant') return []
  const files = new Map<string, GeneratedFile>()
  const pathAliases = new Map<string, string>()
  const omittedInputs = new Set<string>()
  const add = (raw: string, source: GeneratedFile['source'], name?: string, explicitUrl = false) => {
    if (!raw || raw.length > MAX_PATH || files.size >= MAX_FILES) return
    const url = explicitUrl || /^https?:\/\//i.test(raw) || raw.startsWith('/api/v1/')
      ? generatedResourceUrl(raw, baseUrl) : undefined
    const path = url ? undefined : generatedLocalPath(raw)
    if ((!url && !path) || (explicitUrl && !url)) return
    if (path && pathAliases.has(path)) return
    if (source === 'answer' && path && omittedInputs.has(path)) return
    const id = url || path!
    if (files.has(id)) return
    let urlName = ''
    if (url) { try { urlName = basename(new URL(url).pathname) } catch { /* Already validated. */ } }
    files.set(id, { id, name: name?.trim() || (url ? urlName : basename(path!)) || 'file',
      ...(url ? { url } : { path }), source })
  }
  const artifact = (value: unknown, source: GeneratedFile['source'], normalizePath: (path: string) => string = path => path) => {
    const item = parseObject(value)
    const name = text(item.name) || text(item.file_name) || text(item.filename)
    const url = text(item.url) || text(item.preview_url) || text(object(item.image_url).url)
    const resource = generatedResourceUrl(url, baseUrl)
    const rawPath = normalizePath(text(item.path) || text(item.file_path) || text(item.output_path))
    const path = generatedLocalPath(rawPath)
    if (resource) {
      if (path && pathAliases.has(path)) return
      if (path) files.delete(path)
      add(resource, source, name, true)
      if (path && files.has(resource)) pathAliases.set(path, resource)
    } else if (!url) add(rawPath, source, name)
    else if (path) omittedInputs.add(path)
  }
  for (const item of message.artifacts.slice(0, MAX_FILES * 2)) artifact(item, 'artifact')

  for (const item of message.turn?.items ?? []) {
    if (item.kind !== 'tool') continue
    const name = item.name.split(/[./:]/).at(-1)?.toLowerCase() || ''
    const input = parseObject(item.input)
    const inputPath = text(input.path) || text(input.file_path) || text(input.filename)
    const omitAnswerInput = () => {
      const path = generatedLocalPath(inputPath)
      if (path) omittedInputs.add(path)
    }
    if (item.status !== 'completed') { omitAnswerInput(); continue }
    if (/^(?:read|read_file|read_text_file|view_file|file_search|search_files)$/.test(name)) {
      omitAnswerInput()
      continue
    }
    const outcome = toolOutcome(item.result)
    if (outcome === 'failure') { omitAnswerInput(); continue }
    const result = parseObject(item.result)
    const resolvedPath = WRITE_TOOL.test(name) && outcome === 'success' ? generatedLocalPath(text(result.resolved_path)) : undefined
    const requestedPath = generatedLocalPath(inputPath)
    if (resolvedPath && requestedPath && resolvedPath !== requestedPath) omitAnswerInput()
    // Normalize this call's echoed request path only; later tools can write it separately.
    const normalizeOutputPath = (path: string) => resolvedPath && requestedPath && generatedLocalPath(path) === requestedPath ? resolvedPath : path
    // Explicit output fields are authoritative even without a success envelope.
    for (const key of ['artifacts', 'output_files', 'generated_files']) {
      const outputs = result[key]
      if (Array.isArray(outputs)) for (const output of outputs.slice(0, MAX_FILES)) {
        if (typeof output === 'string') add(normalizeOutputPath(output), 'tool')
        else artifact(output, 'tool', normalizeOutputPath)
      }
    }
    for (const key of ['output_path', 'output_file', 'saved_path']) add(normalizeOutputPath(text(result[key])), 'tool')
    if (WRITE_TOOL.test(name)) {
      if (outcome !== 'success') { omitAnswerInput(); continue }
      artifact(result, 'tool', normalizeOutputPath)
      add(resolvedPath || inputPath, 'tool')
    }
  }

  // Skip Markdown parsing for ordinary answers and incomplete streamed paths.
  if (message.status !== 'completed' || !message.content || message.content.length > MAX_TEXT
    || !/(?:\/|\]\s*[:(])/.test(message.content)) return [...files.values()]
  const root = parser.parse(message.content) as MarkdownNode
  const definitions = new Map<string, string>()
  const definitionsOf = (node: MarkdownNode) => {
    if (node.type === 'definition' && node.identifier && node.url) definitions.set(node.identifier.toLowerCase(), node.url)
    for (const child of node.children ?? []) definitionsOf(child)
  }
  definitionsOf(root)
  const outsidePaths = (value: string) => value.replace(/`[^`]*`/g, ' ').replace(/\[[^\]]*\]\([^)]*\)/g, ' ').replace(BARE_PATH, ' ')
  const isNonOutput = (node: MarkdownNode, context?: MarkdownNode, offset = 0, length?: number) => {
    const nodeStart = node.position?.start.offset
    const contextStart = context?.position?.start.offset
    const contextEnd = context?.position?.end.offset
    if (nodeStart === undefined || contextStart === undefined || contextEnd === undefined) return false
    const start = nodeStart + offset
    const end = length === undefined ? node.position?.end.offset : start + length
    if (end === undefined) return false
    // Inspect the adjacent clause outside the candidate. Filenames such as
    // example.pdf/示例.pdf are data; a later sentence about a missing input is separate.
    const nearby = (raw: string, before: boolean) => {
      const clauses = outsidePaths(raw).split(CLAUSE_BREAK)
      const clause = (before ? clauses.at(-1) : clauses[0]) || ''
      const parts = clause.split(/[，,]/)
      const closest = (before ? parts.at(-1) : parts[0]) || ''
      if (closest.trim()) return closest
      const adjacent = (before ? parts.at(-2) : parts[1]) || ''
      if (!before && /^(?:旧|原|输入|源|参考|另|old\b|input\b|source\b|another\b)/i.test(adjacent.trim())) return ''
      return adjacent
    }
    const before = nearby(message.content.slice(contextStart, start), true)
    const after = nearby(message.content.slice(end, contextEnd), false)
    return NON_OUTPUT.test(`${before} ${after}`)
  }
  const visit = (node: MarkdownNode, parentContext?: MarkdownNode) => {
    if (['code', 'blockquote', 'html', 'definition', 'image', 'imageReference'].includes(node.type)) return
    const context = ['paragraph', 'heading', 'tableCell'].includes(node.type) ? node : parentContext
    if (node.type === 'link' || node.type === 'linkReference') {
      const raw = node.url || definitions.get(node.identifier?.toLowerCase() || '') || ''
      const name = (node.children ?? []).map(child => child.value || '').join('')
      const path = generatedLocalPath(raw)
      const resource = generatedResourceUrl(raw, baseUrl)
      if (((path && (/^file:/i.test(raw) || FILE_SUFFIX.test(path)))
        || (resource && (FILE_SUFFIX.test(new URL(resource).pathname) || FILE_SUFFIX.test(name))))
        && !isNonOutput(node, context)) add(raw, 'answer', name)
      return
    }
    if (node.type === 'inlineCode') {
      if (!isNonOutput(node, context)) add(node.value || '', 'answer')
      return
    }
    if (node.type === 'text') {
      for (const match of (node.value || '').matchAll(BARE_PATH)) {
        const offset = match.index + match[0].indexOf(match[1])
        if (!isNonOutput(node, context, offset, match[1].length)) add(match[1], 'answer')
      }
      return
    }
    for (const child of node.children ?? []) visit(child, context)
  }
  visit(root)
  return [...files.values()]
}
