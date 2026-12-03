import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { useTranslation } from '@/i18n/react-i18next-compat'
import { Button } from '@/components/ui/button'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { isPlatformTauri } from '@/lib/platform/utils'
import { formatRuntimeCommandError } from '@/lib/runtime-contract'
import type { GeneratedFile } from '@/lib/generated-files'

/** Runtime 侧一次最多接受 64 条 path，超过就分批请求。父层投影最多给 32 条。 */
const MAX_INSPECT_PATHS = 64
/** 浮窗里先露出的条目数；其余由用户显式展开。 */
const COMPACT_PREVIEW = 3

type GeneratedFileAction = 'reveal'

interface InspectResult {
  path: string
  available: boolean
  reason?: string
  size?: number
}

interface RowState {
  phase: 'pending' | 'ready' | 'error'
  available: boolean
  reason?: string
  size?: number
  error?: string
  action: GeneratedFileAction | null
  actionError: { action: GeneratedFileAction; message: string } | null
}

interface ResolvedTarget {
  kind: 'url' | 'native' | 'blocked'
  href?: string
  reason?: string
}

const REASON_KEYS: Record<string, string> = {
  invalid_path: 'chat:generatedFiles.reason.invalid_path',
  outside_scope: 'chat:generatedFiles.reason.outside_scope',
  permission_denied: 'chat:generatedFiles.reason.permission_denied',
  remote_file: 'chat:generatedFiles.reason.remote_file',
  unsupported: 'chat:generatedFiles.reason.unsupported',
  missing: 'chat:generatedFiles.reason.missing',
  open_failed: 'chat:generatedFiles.reason.open_failed',
  unauthorized: 'chat:generatedFiles.reason.unauthorized',
  no_resource: 'chat:generatedFiles.reason.no_resource',
}

/** 只把已知 reason 映射到文案，未知值回落为通用不可用，避免把内部代码漏到界面。 */
const reasonKey = (reason?: string): string =>
  (reason !== undefined ? REASON_KEYS[reason] : undefined) ??
  'chat:generatedFiles.reason.unknown'

/**
 * 动作失败里可能带机器 reason（Rust `Err("missing")`、`{ reason }`、
 * `"missing: ..."`）。只识别已知集合，其余继续按普通错误展示。
 */
const actionErrorReason = (cause: unknown): string | undefined => {
  const fromValue = (value: unknown): string | undefined => {
    if (typeof value !== 'string') return undefined
    const token = value.trim().split(/[\s:]+/, 1)[0]
    return token in REASON_KEYS ? token : undefined
  }
  const direct = fromValue(cause)
  if (direct) return direct
  if (cause && typeof cause === 'object') {
    const record = cause as Record<string, unknown>
    for (const key of ['reason', 'code', 'message']) {
      const found = fromValue(record[key])
      if (found) return found
    }
  }
  return undefined
}

/**
 * 这些 reason 表示文件已不可操作：行转为“不可用”，重试改为重新 inspect。
 * `open_failed` 不在其中，它是可重试的动作失败。
 */
const INVALIDATING_ACTION_REASONS = new Set([
  'missing', 'outside_scope', 'unsupported', 'invalid_path', 'remote_file',
  'permission_denied', 'unauthorized', 'no_resource',
])

/** 只接受 http(s) 且不带 userinfo 的资源基址；其他协议不能作为同源判断依据。 */
const httpUrl = (value?: string): URL | undefined => {
  if (!value) return undefined
  try {
    const url = new URL(value)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined
    if (url.username || url.password) return undefined
    return url
  } catch {
    return undefined
  }
}

/**
 * 只承认真正的回环地址：localhost、IPv6 ::1，以及 127.0.0.0/8 的四段 IPv4。
 * 不能只用 /^127\./：像 127.0.0.1.evil.com 这样的域名会被 URL 接受，
 * 但实际不是本机，交给原生动作会越过本机边界。
 */
const isLoopbackHost = (hostname: string): boolean => {
  const host = hostname.toLowerCase()
  if (host === 'localhost' || host === '[::1]' || host === '::1') return true
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host)
  if (!match) return false
  const octets = match.slice(1).map(part => Number(part))
  return octets[0] === 127 && octets.every(octet => octet >= 0 && octet <= 255)
}

/**
 * 同源、无 userinfo 的 http(s) 地址才允许作为外部链接。
 * 与 `sessionResourceUrl` 的判定保持一致；父层投影还会再过滤一次。
 */
const sameOriginHttpUrl = (value: string | undefined, base: URL | undefined): string | undefined => {
  if (!value || !base || /^file:/i.test(value)) return undefined
  try {
    const url = new URL(value, base)
    if (!['http:', 'https:'].includes(url.protocol)) return undefined
    if (url.origin !== base.origin) return undefined
    if (url.username || url.password) return undefined
    return url.href
  } catch {
    return undefined
  }
}

export function GeneratedFilePathLink({ path, resourceBaseUrl, children }: {
  path: string
  resourceBaseUrl?: string
  children: ReactNode
}) {
  const { t } = useTranslation()
  const native = isPlatformTauri()
  const base = useMemo(() => httpUrl(resourceBaseUrl), [resourceBaseUrl])
  const canReveal = native && Boolean(base && isLoopbackHost(base.hostname))
  const [pending, setPending] = useState(false)
  const [failure, setFailure] = useState<string>()
  const reveal = async () => {
    if (!canReveal || pending) return
    setPending(true)
    setFailure(undefined)
    try {
      await invoke('generated_file_action', {
        request: { path, resource_base_url: resourceBaseUrl, action: 'reveal' },
      })
    } catch (cause) {
      setFailure(actionErrorReason(cause) ?? 'open_failed')
    } finally {
      setPending(false)
    }
  }

  if (!canReveal) {
    return (
      <span className="text-muted-foreground" title={t(`chat:generatedFiles.reason.${gateReason(native, base)}`)}>
        {children}
      </span>
    )
  }

  const name = path.split('/').at(-1) || path
  return (
    <span className="inline">
      <button
        type="button"
        className="cursor-pointer text-primary underline decoration-primary/60 underline-offset-2 hover:decoration-primary disabled:cursor-wait"
        aria-label={t('chat:generatedFiles.showInFolder', { name })}
        disabled={pending}
        onClick={() => void reveal()}
      >
        {children}
      </button>
      {failure && (
        <span className="ml-1 inline-flex items-center gap-1 text-xs text-destructive" role="alert">
          {t(reasonKey(failure))}
          <button type="button" className="underline" onClick={() => void reveal()}>
            {t('chat:generatedFiles.retry')}
          </button>
        </span>
      )}
    </span>
  )
}

const fileKey = (file: GeneratedFile, index: number): string =>
  file.id || file.path || `${index}:${file.name}`

const gateReason = (native: boolean, base: URL | undefined): string => {
  if (!native) return 'unsupported'
  if (!base) return 'no_resource'
  return 'remote_file'
}

/** 本机文件名始终定位所在目录；没有本机路径时才使用同源资源链接。 */
const resolveTarget = (
  file: GeneratedFile,
  canNative: boolean,
  native: boolean,
  base: URL | undefined
): ResolvedTarget => {
  if (file.path && canNative) return { kind: 'native' }
  const href = sameOriginHttpUrl(file.url, base)
  if (href) return { kind: 'url', href }
  if (file.path) {
    return canNative ? { kind: 'native' } : { kind: 'blocked', reason: gateReason(native, base) }
  }
  return { kind: 'blocked', reason: file.url ? 'remote_file' : 'missing' }
}

const buildInitialRows = (
  files: GeneratedFile[],
  canNative: boolean,
  native: boolean,
  base: URL | undefined
): Record<string, RowState> => {
  const rows: Record<string, RowState> = {}
  files.forEach((file, index) => {
    const target = resolveTarget(file, canNative, native, base)
    rows[fileKey(file, index)] = target.kind === 'native'
      ? { phase: 'pending', available: false, action: null, actionError: null }
      : target.kind === 'url'
        ? { phase: 'ready', available: true, action: null, actionError: null }
        : { phase: 'ready', available: false, reason: target.reason, action: null, actionError: null }
  })
  return rows
}

const chunk = <T,>(items: T[], size: number): T[][] => {
  const batches: T[][] = []
  for (let index = 0; index < items.length; index += size) {
    batches.push(items.slice(index, index + size))
  }
  return batches
}

const formatSize = (bytes?: number): string | undefined => {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return undefined
  if (bytes < 1024) return `${bytes} B`
  const units = ['KB', 'MB', 'GB', 'TB']
  let value = bytes / 1024
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit += 1
  }
  return `${value < 10 ? value.toFixed(1) : Math.round(value)} ${units[unit]}`
}

export function GeneratedFilesCard({ files, resourceBaseUrl, compact = false }: {
  files: GeneratedFile[]
  resourceBaseUrl?: string
  compact?: boolean
}) {
  const { t } = useTranslation()
  const listId = useId()
  const [expanded, setExpanded] = useState(false)

  const native = isPlatformTauri()
  const base = useMemo(() => httpUrl(resourceBaseUrl), [resourceBaseUrl])
  const canNative = native && Boolean(base && isLoopbackHost(base.hostname))

  // 内容签名把 props 变化收敛成一次状态重置；父层传新数组但内容不变时保持既有状态。
  const signature = useMemo(() => JSON.stringify({
    native: canNative,
    base: resourceBaseUrl ?? '',
    files: files.map(file => [file.id, file.name, file.path ?? '', file.url ?? '', file.source]),
  }), [files, resourceBaseUrl, canNative])

  const filesRef = useRef(files)
  filesRef.current = files
  const baseRef = useRef(resourceBaseUrl)
  baseRef.current = resourceBaseUrl
  const aliveRef = useRef(true)
  const generationRef = useRef(0)
  const tokensRef = useRef<Record<string, number>>({})

  const [state, setState] = useState<{ signature: string; rows: Record<string, RowState> }>(
    () => ({ signature, rows: buildInitialRows(files, canNative, native, base) })
  )

  const keyedNow = () => filesRef.current.map((file, index) => ({ file, key: fileKey(file, index) }))

  const nativeKeysForPaths = (paths: string[]): string[] => {
    const wanted = new Set(paths)
    const keys: string[] = []
    for (const { file, key } of keyedNow()) {
      if (!file.path || !wanted.has(file.path)) continue
      if (resolveTarget(file, canNative, native, base).kind !== 'native') continue
      keys.push(key)
    }
    return keys
  }

  const claimTokens = (keys: string[]): Map<string, number> => {
    const tokens = new Map<string, number>()
    for (const key of keys) {
      const token = (tokensRef.current[key] ?? 0) + 1
      tokensRef.current[key] = token
      tokens.set(key, token)
    }
    return tokens
  }

  const applyInspection = (
    batch: string[],
    results: InspectResult[],
    generation: number,
    sig: string,
    tokens: Map<string, number>
  ) => {
    if (!aliveRef.current || generationRef.current !== generation) return
    const wanted = new Set(batch)
    const byPath = new Map(results.map(result => [result.path, result]))
    const entries = keyedNow().filter(({ file }) =>
      Boolean(file.path) && wanted.has(file.path!)
      && resolveTarget(file, canNative, native, base).kind === 'native')
    setState(prev => {
      if (prev.signature !== sig) return prev
      const rows = { ...prev.rows }
      for (const { file, key } of entries) {
        const token = tokens.get(key)
        if (token === undefined || tokensRef.current[key] !== token) continue
        const row = rows[key]
        if (!row) continue
        const result = file.path ? byPath.get(file.path) : undefined
        rows[key] = result
          ? { ...row, phase: 'ready', available: result.available, reason: result.reason, size: result.size, error: undefined }
          : { ...row, phase: 'ready', available: false, reason: 'missing', size: undefined, error: undefined }
      }
      return { ...prev, rows }
    })
  }

  const applyInspectionError = (
    batch: string[],
    message: string,
    generation: number,
    sig: string,
    tokens: Map<string, number>
  ) => {
    if (!aliveRef.current || generationRef.current !== generation) return
    const wanted = new Set(batch)
    setState(prev => {
      if (prev.signature !== sig) return prev
      const rows = { ...prev.rows }
      for (const { file, key } of keyedNow()) {
        if (!file.path || !wanted.has(file.path)) continue
        if (resolveTarget(file, canNative, native, base).kind !== 'native') continue
        const token = tokens.get(key)
        if (token === undefined || tokensRef.current[key] !== token) continue
        const row = rows[key]
        if (!row) continue
        rows[key] = { ...row, phase: 'error', available: false, error: message }
      }
      return { ...prev, rows }
    })
  }

  const inspectPaths = async (paths: string[], generation: number, sig: string) => {
    await Promise.all(chunk(Array.from(new Set(paths)), MAX_INSPECT_PATHS).map(async batch => {
      const tokens = claimTokens(nativeKeysForPaths(batch))
      try {
        const results = await invoke<InspectResult[]>('generated_files_inspect', {
          request: { paths: batch, resource_base_url: baseRef.current },
        })
        applyInspection(batch, results, generation, sig, tokens)
      } catch (cause) {
        applyInspectionError(batch, formatRuntimeCommandError(cause), generation, sig, tokens)
      }
    }))
  }

  const retryInspect = (file: GeneratedFile, key: string) => {
    if (!canNative || !file.path) return
    const path = file.path
    const generation = generationRef.current
    const token = (tokensRef.current[key] ?? 0) + 1
    tokensRef.current[key] = token
    setState(prev => {
      const row = prev.rows[key]
      if (!row) return prev
      return { ...prev, rows: { ...prev.rows, [key]: { ...row, phase: 'pending', error: undefined, actionError: null } } }
    })
    void invoke<InspectResult[]>('generated_files_inspect', {
      request: { paths: [path], resource_base_url: baseRef.current },
    }).then(results => {
      if (!aliveRef.current || generationRef.current !== generation || tokensRef.current[key] !== token) return
      const result = results.find(item => item.path === path)
      setState(prev => {
        const row = prev.rows[key]
        if (!row) return prev
        return { ...prev, rows: { ...prev.rows, [key]: result
          ? { ...row, phase: 'ready', available: result.available, reason: result.reason, size: result.size, error: undefined }
          : { ...row, phase: 'ready', available: false, reason: 'missing', error: undefined } } }
      })
    }).catch(cause => {
      if (!aliveRef.current || generationRef.current !== generation || tokensRef.current[key] !== token) return
      const message = formatRuntimeCommandError(cause)
      setState(prev => {
        const row = prev.rows[key]
        if (!row) return prev
        return { ...prev, rows: { ...prev.rows, [key]: { ...row, phase: 'error', available: false, error: message } } }
      })
    })
  }

  const runAction = (file: GeneratedFile, key: string, action: GeneratedFileAction) => {
    if (!canNative || !file.path || !isLoopbackHost(base?.hostname ?? '')) return
    const path = file.path
    const generation = generationRef.current
    const token = (tokensRef.current[key] ?? 0) + 1
    tokensRef.current[key] = token
    setState(prev => {
      const row = prev.rows[key]
      if (!row) return prev
      return { ...prev, rows: { ...prev.rows, [key]: { ...row, action, actionError: null } } }
    })
    void invoke('generated_file_action', {
      request: { path, resource_base_url: baseRef.current, action },
    }).then(() => {
      if (!aliveRef.current || generationRef.current !== generation || tokensRef.current[key] !== token) return
      setState(prev => {
        const row = prev.rows[key]
        if (!row) return prev
        return { ...prev, rows: { ...prev.rows, [key]: { ...row, action: null } } }
      })
    }).catch(cause => {
      if (!aliveRef.current || generationRef.current !== generation || tokensRef.current[key] !== token) return
      const reason = actionErrorReason(cause)
      if (reason !== undefined && INVALIDATING_ACTION_REASONS.has(reason)) {
        // 文件在 inspect 之后失效：保留已验证的 reason，行转不可用，
        // 重试入口走重新 inspect 而不是继续对旧 path 调用动作。
        setState(prev => {
          const row = prev.rows[key]
          if (!row) return prev
          return { ...prev, rows: { ...prev.rows, [key]: {
            ...row, phase: 'ready', available: false, reason, size: undefined,
            error: undefined, action: null, actionError: null,
          } } }
        })
        return
      }
      const message = reason === 'open_failed'
        ? t(reasonKey('open_failed'))
        : formatRuntimeCommandError(cause)
      setState(prev => {
        const row = prev.rows[key]
        if (!row) return prev
        return { ...prev, rows: { ...prev.rows, [key]: { ...row, action: null, actionError: { action, message } } } }
      })
    })
  }

  useEffect(() => {
    aliveRef.current = true
    return () => {
      aliveRef.current = false
      generationRef.current += 1
    }
  }, [])

  useEffect(() => {
    const generation = ++generationRef.current
    tokensRef.current = {}
    const current = filesRef.current
    setState({ signature, rows: buildInitialRows(current, canNative, native, httpUrl(baseRef.current)) })
    if (!canNative) return
    const paths = current
      .filter(file => resolveTarget(file, canNative, native, httpUrl(baseRef.current)).kind === 'native')
      .map(file => file.path)
      .filter((path): path is string => Boolean(path))
    if (!paths.length) return
    void inspectPaths(paths, generation, signature)
    // 签名已经覆盖 files/resourceBaseUrl/canNative；inspectPaths 只读 refs 和 setState。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [signature, canNative])

  useEffect(() => {
    setExpanded(false)
  }, [signature])

  const rows = state.signature === signature
    ? state.rows
    : buildInitialRows(files, canNative, native, base)
  const keyed = files.map((file, index) => ({ file, key: fileKey(file, index) }))
  const visible = compact && !expanded ? keyed.slice(0, COMPACT_PREVIEW) : keyed
  const title = t('chat:generatedFiles.title', { count: files.length })

  return (
    <section
      data-testid="generated-files-card"
      data-density={compact ? 'compact' : 'full'}
      aria-label={title}
      className="my-2 min-w-0 rounded-md border bg-card p-3 text-sm"
    >
      <p className="font-medium">{title}</p>
      {compact && files.length > COMPACT_PREVIEW && !expanded && (
        <p className="mt-1 text-xs text-muted-foreground">{t('chat:generatedFiles.compactLimit')}</p>
      )}
      {!files.length && <p className="mt-1 text-xs text-muted-foreground">{t('chat:generatedFiles.empty')}</p>}
      {files.length > 0 && (
        <ul id={listId} aria-label={t('chat:generatedFiles.listLabel')} className="mt-2 min-w-0">
          {visible.map(({ file, key }) => {
            const row: RowState = rows[key] ?? {
              phase: 'pending', available: false, action: null, actionError: null,
            }
            const target = resolveTarget(file, canNative, native, base)
            const name = file.name || file.path || '—'
            const busy = row.action !== null
            const openEnabled = target.kind === 'url'
              || (target.kind === 'native' && row.phase === 'ready' && row.available && !busy)
            const inspectRetry = canNative && Boolean(file.path)
              && (row.phase === 'error' || (row.phase === 'ready' && !row.available))
            const secondary = file.path || (target.kind === 'url' ? target.href : file.url)
            const size = formatSize(row.size)
            const openAria = t('chat:generatedFiles.open', { name })
            const nameClasses = 'min-w-0 shrink justify-start whitespace-normal text-left [overflow-wrap:anywhere] text-foreground underline underline-offset-4 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50'
            return (
              <li key={key} data-source={file.source} className="min-w-0 border-t py-2 first:border-t-0 first:pt-0">
                <div className="flex min-w-0 flex-wrap items-start gap-x-2 gap-y-1">
                  {target.kind === 'url' ? (
                    <a
                      href={target.href}
                      target="_blank"
                      rel="noopener noreferrer"
                      aria-label={openAria}
                      className={nameClasses}
                    >
                      {name}
                    </a>
                  ) : (
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <Button
                          variant="link"
                          type="button"
                          aria-label={t('chat:generatedFiles.showInFolder', { name })}
                          disabled={!openEnabled}
                          onClick={() => runAction(file, key, 'reveal')}
                          className={`h-auto p-0 ${nameClasses}`}
                        >
                          {name}
                        </Button>
                      </TooltipTrigger>
                      {target.kind === 'native' && <TooltipContent>{t('chat:generatedFiles.reveal')}</TooltipContent>}
                    </Tooltip>
                  )}
                </div>
                {secondary && (
                  <p className="mt-1 min-w-0 text-xs text-muted-foreground [overflow-wrap:anywhere]">
                    {secondary}
                    {size ? <span> · {size}</span> : null}
                  </p>
                )}
                {row.phase === 'pending' && (
                  <p role="status" className="mt-1 text-xs text-muted-foreground">
                    {t('chat:generatedFiles.checking')}
                  </p>
                )}
                {row.phase === 'ready' && !row.available && row.reason && (
                  <p className="mt-1 break-words text-xs text-muted-foreground">
                    {t(reasonKey(row.reason))}
                    {inspectRetry && (
                      <Button variant="link" size="sm" type="button" className="ml-1 h-auto p-0 text-xs text-foreground underline underline-offset-4"
                        onClick={() => retryInspect(file, key)}>
                        {t('chat:generatedFiles.retry')}
                      </Button>
                    )}
                  </p>
                )}
                {row.phase === 'error' && (
                  <p role="alert" className="mt-1 break-words text-xs text-destructive">
                    {row.error || t('chat:generatedFiles.inspectFailed')}
                    {inspectRetry && (
                      <Button variant="link" size="sm" type="button" className="ml-1 h-auto p-0 text-xs text-foreground underline underline-offset-4"
                        onClick={() => retryInspect(file, key)}>
                        {t('chat:generatedFiles.retry')}
                      </Button>
                    )}
                  </p>
                )}
                {row.action && (
                  <p role="status" className="mt-1 text-xs text-muted-foreground">
                    {t('chat:generatedFiles.busy')}
                  </p>
                )}
                {row.actionError && (
                  <p role="alert" className="mt-1 break-words text-xs text-destructive">
                    {row.actionError.message}
                    <Button variant="link" size="sm" type="button" className="ml-1 h-auto p-0 text-xs text-foreground underline underline-offset-4"
                      onClick={() => runAction(file, key, row.actionError!.action)}>
                      {t('chat:generatedFiles.retry')}
                    </Button>
                  </p>
                )}
              </li>
            )
          })}
        </ul>
      )}
      {compact && files.length > COMPACT_PREVIEW && (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="mt-2"
          aria-expanded={expanded}
          aria-controls={listId}
          onClick={() => setExpanded(value => !value)}
        >
          {expanded
            ? t('chat:generatedFiles.showLess')
            : t('chat:generatedFiles.showAll', { count: files.length })}
        </Button>
      )}
    </section>
  )
}
