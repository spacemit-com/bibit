import { useEffect, useMemo } from 'react'
import { IconAlertCircle, IconCircleCheck, IconCpu, IconLoader2, IconRefresh } from '@tabler/icons-react'
import { Button } from '@/components/ui/button'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { cn } from '@/lib/utils'
import { useAppTranslation } from '@/i18n/hooks'
import { projectLocalModels, type LocalModel } from '@/lib/local-model-status'
import { refreshLocalModels, subscribeLocalModels, useLocalModelStatus } from '@/stores/local-model-status-store'

function useProjection() {
  const { t } = useAppTranslation()
  const snapshot = useLocalModelStatus((s) => s.snapshot)
  const error = useLocalModelStatus((s) => s.error)
  const projection = useMemo(() => projectLocalModels(snapshot), [snapshot])
  const stale = Boolean(error) || Boolean(snapshot && Date.now() - snapshot.checked_at > 90_000)
  const summary = stale ? t('localModels:stale')
    : projection.problems === 1 ? t('localModels:oneProblem')
    : projection.problems > 1 ? t('localModels:problems', { count: projection.problems })
    : projection.pending ? t('localModels:pending')
    : !snapshot || projection.unknown || projection.notices.length ? t('localModels:unknown')
    : t('localModels:ready')
  return { snapshot, error, projection, stale, summary }
}

function ModelRow({ model, stale }: { model: LocalModel; stale: boolean }) {
  const { t, i18n } = useAppTranslation()
  const primaryLabel = t(`localModels:labels.${model.label}`)
  const label = model.sharedLabel
    ? `${primaryLabel} / ${t(`localModels:labels.${model.sharedLabel}`)}`
    : primaryLabel
  const status = t(`localModels:states.${model.enabled ? model.state : 'disabled'}`)
  const fault = model.recentFault
  const busy = model.state === 'loading' || model.state === 'downloading'
  const problem = model.enabled && (model.state === 'error' || model.state === 'missing')
  const Icon = busy ? IconLoader2 : problem ? IconAlertCircle
    : model.state === 'loaded' ? IconCircleCheck : IconCpu
  return (
    <li className="flex gap-3 py-3">
      <Icon aria-hidden className={cn('mt-0.5 size-4 shrink-0 text-muted-foreground', busy && 'animate-spin motion-reduce:animate-none', problem && 'text-destructive')} />
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
          <span className="text-sm font-medium">{label}</span>
          <span className={cn('text-xs', problem ? 'text-destructive' : 'text-muted-foreground')}>
            {stale ? t('localModels:previousStatus', { status }) : status}
          </span>
        </div>
        <p className="mt-1 break-all text-xs text-muted-foreground">{model.id}</p>
        <p className="mt-1 text-xs text-muted-foreground">{model.owner}</p>
        {model.state === 'downloading' && model.progress !== undefined && (
          <div className="mt-2 flex items-center gap-2">
            <progress aria-label={t('localModels:downloadProgress', { model: label })} value={model.progress} max={100} className="h-1.5 flex-1 accent-primary" />
            <span className="text-xs tabular-nums text-muted-foreground">{new Intl.NumberFormat(i18n.language, { style: 'percent' }).format(model.progress / 100)}</span>
          </div>
        )}
        {model.detailKey && <p className="mt-2 text-xs text-muted-foreground">{t(`localModels:${model.detailKey}`)}</p>}
        {(model.detail || fault) && (
          <details className="mt-2 break-words text-xs leading-relaxed text-muted-foreground">
            <summary className="cursor-pointer">{t('localModels:diagnostics')}</summary>
            {model.detail && <p>{model.detail}</p>}
            {fault && <p>{fault.occurred
              ? t('localModels:recentFaultAt', { time: new Date(fault.occurred).toLocaleString(i18n.language), message: fault.message })
              : t('localModels:recentFault', { message: fault.message })}</p>}
          </details>
        )}
      </div>
    </li>
  )
}

/** 依附现有顶部栏的非模态检查面板；文字对话始终可用。 */
export function LocalModelStatusControl() {
  const { t, i18n } = useAppTranslation()
  const open = useLocalModelStatus((s) => s.open)
  const refreshing = useLocalModelStatus((s) => s.refreshing)
  const { snapshot, error, projection, stale, summary } = useProjection()
  useEffect(() => subscribeLocalModels(), [])
  const active = projection.models.filter((model) => model.active)
  const additional = projection.models.filter((model) => !model.active)
  const hasProblem = !stale && projection.problems > 0
  return (
    <Popover open={open} onOpenChange={(value) => {
      useLocalModelStatus.setState({ open: value })
      if (value) void refreshLocalModels()
    }}>
      <PopoverTrigger asChild>
        <Button variant="ghost" size="sm" className="relative z-50 shrink-0 gap-1.5 text-xs" title={summary} aria-label={t('localModels:trigger', { summary })}>
          <IconCpu className="size-4" aria-hidden />
          <span className="hidden sm:inline">{t('localModels:title')}</span>
          <span className={cn('size-1.5 rounded-full bg-muted-foreground', hasProblem && 'bg-destructive', !stale && projection.pending > 0 && 'bg-primary')} aria-hidden />
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-[min(30rem,calc(100vw-2rem))] p-0" aria-label={t('localModels:dialog')}>
        <div className="flex items-start justify-between gap-3 border-b px-4 py-3">
          <div>
            <h2 className="text-sm font-medium">{t('localModels:title')}</h2>
            <p className="mt-1 text-xs leading-relaxed text-muted-foreground" role="status">{summary}</p>
          </div>
          <Button variant="ghost" size="icon-sm" disabled={refreshing} onClick={() => void refreshLocalModels()} aria-label={t('localModels:refresh')} title={t('localModels:refresh')}>
            <IconRefresh className={cn('size-4', refreshing && 'animate-spin motion-reduce:animate-none')} />
          </Button>
        </div>
        <div className="max-h-[60vh] overflow-y-auto px-4">
          {error && <p className="pt-3 text-xs text-muted-foreground">{t(snapshot ? 'localModels:refreshFailedCached' : 'localModels:refreshFailed')}</p>}
          {!snapshot && !error && <p className="py-5 text-sm text-muted-foreground">{t(refreshing ? 'localModels:loadingStatus' : 'localModels:notChecked')}</p>}
          {active.length > 0 && <ul className="divide-y">{active.map((model) => <ModelRow key={model.key} model={model} stale={stale} />)}</ul>}
          {additional.length > 0 && (
            <details className="border-t py-3">
              <summary className="cursor-pointer text-xs text-muted-foreground focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring">{t('localModels:additional', { count: additional.length })}</summary>
              <ul className="mt-2 divide-y">{additional.map((model) => <ModelRow key={model.key} model={model} stale={stale} />)}</ul>
            </details>
          )}
          {projection.notices.length > 0 && snapshot && <ul className="space-y-1 border-t py-3 text-xs leading-relaxed text-muted-foreground">{projection.notices.map((notice) => <li key={notice}>{t(`localModels:notices.${notice}`)}</li>)}</ul>}
        </div>
        <div className="space-y-1 border-t px-4 py-3 text-xs leading-relaxed text-muted-foreground">
          <p>{t('localModels:onDemand')}</p>
          <p>{t('localModels:embeddingNote')}</p>
          {snapshot && <p className="tabular-nums">{t('localModels:updatedAt', { time: new Date(snapshot.checked_at).toLocaleTimeString(i18n.language) })}</p>}
        </div>
      </PopoverContent>
    </Popover>
  )
}
