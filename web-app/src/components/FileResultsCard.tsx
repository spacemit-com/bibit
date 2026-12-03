import { useEffect, useRef, useState } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { MoreHorizontal } from 'lucide-react'
import { useTranslation } from '@/i18n/react-i18next-compat'
import { Button } from '@/components/ui/button'
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { useConversationCardState, fileSelectionStorageKey, type ConversationCardScope } from '@/stores/conversation-card-state'
import { fileEntryKey, fileReference, type FileResultEntry, type FileResults } from '@/lib/file-results'
import { formatRuntimeCommandError } from '@/lib/runtime-contract'
import { useFileSummary } from './FileSummaryContext'

export function FileResultsCard({ result, resultId, scope, compact = false }: {
  result: FileResults; resultId: string; scope?: ConversationCardScope; compact?: boolean
}) {
  const { t, i18n } = useTranslation()
  const summary = useFileSummary()
  const selectedKey = useConversationCardState(state => scope ? state.fileSelections.find(entry =>
    entry.scope.sessionId === scope.sessionId && entry.scope.targetId === scope.targetId &&
    entry.scope.runtimeId === scope.runtimeId && entry.resultId === resultId)?.reference : undefined)
  const scopeSessionId = scope?.sessionId
  const scopeTargetId = scope?.targetId
  const scopeRuntimeId = scope?.runtimeId
  useEffect(() => {
    if (!scopeSessionId || !scopeRuntimeId) return
    const currentScope = { sessionId: scopeSessionId, targetId: scopeTargetId, runtimeId: scopeRuntimeId }
    const restore = () => useConversationCardState.getState().restoreFileSelection(currentScope, resultId)
    const changed = (event: StorageEvent) => {
      if (event.key === null || event.key === fileSelectionStorageKey(currentScope, resultId)) restore()
    }
    restore()
    window.addEventListener('storage', changed)
    window.addEventListener('focus', restore)
    return () => { window.removeEventListener('storage', changed); window.removeEventListener('focus', restore) }
  }, [scopeSessionId, scopeTargetId, scopeRuntimeId, resultId])
  const visibleEntries = compact ? result.entries.slice(0, 3) : result.entries
  const selected = result.entries.find(entry => fileEntryKey(result, entry) === selectedKey)
  const visibleSelected = visibleEntries.find(entry => fileEntryKey(result, entry) === selectedKey)
  const hiddenSelection = Boolean(compact && selected && !visibleSelected)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const inFlight = useRef(false)
  const alive = useRef(true)
  useEffect(() => { alive.current = true; return () => { alive.current = false } }, [])
  useEffect(() => {
    if (scope && selectedKey && !selected) useConversationCardState.getState().selectFile(scope, resultId)
  }, [selectedKey, selected, scope, resultId])
  const hasScope = Boolean(scope?.sessionId && scope?.targetId)
  const summaryHintId = `file-summary-hint-${resultId}`
  const summaryHint = hiddenSelection || !hasScope ? ''
    : !visibleSelected ? t('chat:fileResults.selectFirst')
    : !fileReference(result, visibleSelected) ? t('chat:fileResults.missingReference')
    : busy || summary.busy ? t('chat:fileResults.summaryBusy')
    : !summary.send ? t('chat:fileResults.summaryUnavailable') : ''
  const missing = t('chat:fileResults.noData')
  const unavailable = !hasScope ? t('chat:fileResults.missingScope') : t('chat:fileResults.missingReference')
  const run = async (entry: FileResultEntry, action: 'open' | 'reveal' | 'summary') => {
    const reference = fileReference(result, entry)
    if (inFlight.current || !reference || !hasScope) return
    inFlight.current = true
    setBusy(true); setError('')
    try {
      if (action === 'summary') {
        if (!summary.send || summary.busy) throw new Error(t('chat:fileResults.summaryUnavailable'))
        await summary.send({ ...scope! }, { ...reference })
      } else {
        const response = await invoke<{ ok: boolean; message?: string }>('file_result_action', {
          request: { action, ...reference },
        })
        if (response?.ok !== true) throw new Error(response?.message || t('chat:fileResults.actionFailed'))
      }
    } catch (cause) {
      if (alive.current) setError(formatRuntimeCommandError(cause))
    } finally {
      inFlight.current = false
      if (alive.current) setBusy(false)
    }
  }
  const scoreField = (entry: FileResultEntry): readonly [string, string | null] =>
    entry.score_source === 'filesearch.relative_confidence' && entry.score !== null
      ? ['relativeScore', String(entry.score)] : ['score', null]
  const modified = (seconds: number | null) => {
    if (seconds === null) return missing
    const date = new Date(seconds * 1000)
    return Number.isNaN(date.getTime()) ? missing : date.toLocaleString(i18n.language)
  }
  return (
    <section className="my-2 min-w-0 rounded-md border bg-card p-3 text-sm" data-testid="file-results-card" data-density={compact ? 'compact' : 'full'} aria-label={t('chat:fileResults.title', { count: result.total_count })}>
      <p className="font-medium">{t('chat:fileResults.title', { count: result.total_count })}</p>
      <p className="text-xs text-muted-foreground">{t('chat:fileResults.readOnly')}</p>
      {result.count_scope === 'service_top_k' && <p className="text-xs text-muted-foreground">{t('chat:fileResults.candidateCount')}</p>}
      {result.truncated && <p className="text-xs text-muted-foreground">{t('chat:fileResults.truncated')}</p>}
      {compact && result.entries.length > 3 && <p className="text-xs text-muted-foreground">{t('chat:fileResults.compactLimit')}</p>}
      {!result.entries.length && <p>{t('chat:fileResults.empty')}</p>}
      <RadioGroup value={selectedKey ?? ''} onValueChange={value => { if (scope) useConversationCardState.getState().selectFile(scope, resultId, value) }} aria-label={t('chat:fileResults.selection')}>
        {visibleEntries.map((entry, index) => {
          const key = fileEntryKey(result, entry)
          const enabled = hasScope && Boolean(fileReference(result, entry))
          const name = entry.name || missing
          return <FileResultRow key={key} value={key} name={name} disabled={!enabled || busy}
            onAction={action => void run(entry, action)}
            selectLabel={t('chat:fileResults.select', { name, index: index + 1 })}
            openLabel={t('chat:fileResults.open', { name, index: index + 1 })} revealLabel={t('chat:fileResults.reveal')}
            menuLabel={t('chat:fileResults.menu', { name, index: index + 1 })}>
            <dl className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)] gap-x-2 gap-y-1 text-xs">
              {(compact ? [
                scoreField(entry),
              ] : [
                ['path', entry.path], ['type', entry.type], ['size', entry.size === null ? null : `${entry.size} B`],
                ['modified', modified(entry.modified_at)], ['snippet', entry.snippet || t('chat:fileResults.noSnippet')],
                ['snippetSource', entry.snippet_source ? t(entry.snippet_source === 'content' ? 'chat:fileResults.contentSource' : entry.snippet_source === 'match' ? 'chat:fileResults.matchSource' : 'chat:fileResults.unknownSource') : null], scoreField(entry),
                ['scoreSource', entry.score_source ? t(entry.score_source === 'filesearch.relative_confidence' ? 'chat:fileResults.searchSource' : 'chat:fileResults.unknownSource') : null],
              ] as const).map(([label, value]) => <div className="contents" key={label}>
                <dt className="text-muted-foreground">{t(`chat:fileResults.${label}`)}</dt><dd className="min-w-0 whitespace-pre-wrap break-words [overflow-wrap:anywhere]">{value || (label === 'score' ? t('chat:fileResults.scoreNotProvided') : missing)}</dd>
              </div>)}
            </dl>
            {!enabled && <p className="mt-1 text-xs text-muted-foreground">{unavailable}</p>}
          </FileResultRow>
        })}
      </RadioGroup>
      {!compact && selected && <p className="mt-2 break-all text-xs">{t('chat:fileResults.selected', { path: selected.path })}</p>}
      {hiddenSelection && <p className="mt-2 text-xs text-muted-foreground">{t('chat:fileResults.compactHiddenSelection')}</p>}
      <Button className="mt-2" size="sm" type="button" aria-describedby={summaryHint ? summaryHintId : undefined} disabled={!visibleSelected || !hasScope || !fileReference(result, visibleSelected) || busy || summary.busy || !summary.send}
        onClick={() => { if (visibleSelected) void run(visibleSelected, 'summary') }}>{t('chat:fileResults.summarize')}</Button>
      {summaryHint && <p id={summaryHintId} className="mt-1 text-xs text-muted-foreground">{summaryHint}</p>}
      {busy && <p role="status" className="mt-1 text-xs">{t('chat:fileResults.busy')}</p>}
      {error && <p role="alert" className="mt-2 break-words text-destructive">{error}</p>}
    </section>
  )
}

function FileResultRow({ value, name, disabled, selectLabel, openLabel, revealLabel, menuLabel, onAction, children }: {
  value: string; name: string; disabled: boolean; selectLabel: string; openLabel: string;
  revealLabel: string; menuLabel: string; onAction: (action: 'open' | 'reveal') => void; children: React.ReactNode
}) {
  const [menuOpen, setMenuOpen] = useState(false)
  return <div className="min-w-0 border-t py-2"
    onContextMenu={event => { event.preventDefault(); if (!disabled) setMenuOpen(true) }}
    onKeyDown={event => {
      if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
        event.preventDefault(); if (!disabled) setMenuOpen(true)
      }
    }}>
    <div className="mb-2 flex min-w-0 items-center gap-2">
      <RadioGroupItem value={value} aria-label={selectLabel} />
      <Button variant="link" type="button" className="h-auto min-w-0 shrink justify-start whitespace-normal p-0 text-left break-all" aria-label={openLabel} disabled={disabled} onClick={() => onAction('open')}>{name}</Button>
      <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
        <DropdownMenuTrigger asChild><Button type="button" variant="ghost" size="icon" className="ml-auto shrink-0" aria-label={menuLabel} disabled={disabled}><MoreHorizontal className="size-4" /></Button></DropdownMenuTrigger>
        <DropdownMenuContent><DropdownMenuItem disabled={disabled} onSelect={() => onAction('reveal')}>{revealLabel}</DropdownMenuItem></DropdownMenuContent>
      </DropdownMenu>
    </div>
    {children}
  </div>
}
