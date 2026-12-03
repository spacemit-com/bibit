import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useNavigate } from '@tanstack/react-router'
import type { FeatureServiceApiV1 } from '@bibit/feature-sdk'
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { useTranslation } from '@/i18n/react-i18next-compat'
import { translateForLanguage } from '@/i18n/setup'
import type { ResolvedLanguage } from '@/i18n/supportedLanguages'
import { useDialogContent } from '@/hooks/useDialogContent'
import { useRuntimeStore } from '@/stores/runtime-store'
import { activeFeatureRegistry } from '@/features/activeFeatureRegistry'
import { createDefaultFeatureHostApi } from '@/features/host-api'
import { openFeatureContribution } from '@/features/host-api/featureNavigation'
import { createFeatureRegistryProjection } from './registry'
import { waitForFeatureContribution } from './FeatureContributionReady'
import {
  FeatureInteractionController,
  type FeatureInteractionSource,
  type PendingFeatureInteraction,
} from './featureInteractions'

/** Only the main application mounts this host; plugin pages and other windows do not subscribe. */
export function FeatureInteractionHost() {
  const { t, i18n } = useTranslation()
  const locale: ResolvedLanguage = i18n.language === 'zh-CN' ? 'zh-CN' : 'en'
  const localeRef = useRef({ locale })
  const refreshRef = useRef<(() => void) | null>(null)
  const navigate = useNavigate()
  const navigateRef = useRef(navigate)
  navigateRef.current = navigate
  const controllerRef = useRef<FeatureInteractionController | null>(null)
  const openingFocusRef = useRef(false)
  const [current, setCurrent] = useState<PendingFeatureInteraction>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const content = useDialogContent(current)

  useLayoutEffect(() => {
    if (localeRef.current.locale === locale) return
    localeRef.current = { locale }
    refreshRef.current?.()
  }, [locale])

  useEffect(() => {
    let { runtimeId, runtimeEpoch } = useRuntimeStore.getState()

    const startScope = () => {
      let active = true
      let timer: ReturnType<typeof setTimeout> | undefined
      const sources = (): readonly FeatureInteractionSource[] => {
        const registry = createFeatureRegistryProjection(activeFeatureRegistry, { target: 'desktop', surface: 'main' })
        return registry.features.flatMap(entry => {
          if (!entry.featureInstanceToken) return []
          const api = createDefaultFeatureHostApi(entry.manifest, true, entry.featureInstanceToken, {
            navigate: options => {
              if (!active) throw new Error('Feature interaction scope changed')
              return navigateRef.current(options)
            },
          })
          if (!api.grantedCapabilities.includes('host:actions')) return []
          return (entry.manifest.contributions.interactions ?? []).flatMap(contribution => {
            const service = api.getCapability(`service:${contribution.serviceId}`) as FeatureServiceApiV1<string> | undefined
            if (!service) return []
            const language = localeRef.current
            const localized = entry.manifest.id === 'runtime' && contribution.serviceId === 'runtime' &&
              contribution.listOperationId === 'ui.requests.list.localized'
            const listLocale = localized ? language.locale : undefined
            return [{
              key: JSON.stringify([entry.manifest.id, entry.manifest.version, entry.featureInstanceToken, contribution.id]),
              featureId: entry.manifest.id,
              name: entry.manifest.display.fallbackTitle,
              locale: listLocale,
              isLatestLocale: localized ? () => localeRef.current === language : undefined,
              list: () => service.request({
                serviceId: contribution.serviceId,
                operationId: contribution.listOperationId,
                params: listLocale ? { locale: listLocale } : {},
                timeoutMs: 10_000,
              }),
              respond: receipt => service.request({ serviceId: contribution.serviceId, operationId: contribution.respondOperationId, params: { ...receipt }, timeoutMs: 10_000 }),
              open: async target => {
                if (!active) throw new Error('Feature interaction scope changed')
                const result = await openFeatureContribution({
                  featureId: entry.manifest.id,
                  featureInstanceToken: entry.featureInstanceToken,
                  pluginVersion: entry.manifest.version,
                  navigate: options => {
                    if (!active) throw new Error('Feature interaction scope changed')
                    return navigateRef.current(options)
                  },
                }, target)
                if (result.status !== 'completed') throw new Error('Feature navigation rejected')
                await waitForFeatureContribution(entry.manifest.id, target).ready
              },
            } satisfies FeatureInteractionSource]
          })
        })
      }
      const controller = new FeatureInteractionController(sources, () => {
        if (active) setCurrent(controller.current)
      })
      controllerRef.current = controller
      setCurrent(undefined)
      setError('')
      setBusy(false)
      let polling = false
      let refreshPending = false
      const poll = async () => {
        if (!active || polling) return
        if (timer) clearTimeout(timer)
        polling = true
        refreshPending = false
        await controller.poll()
        polling = false
        if (!active) return
        if (refreshPending) void poll()
        else timer = setTimeout(() => void poll(), document.hidden ? 5000 : 2000)
      }
      refreshRef.current = () => {
        if (polling) refreshPending = true
        else void poll()
      }
      void poll()
      return () => {
        active = false
        if (timer) clearTimeout(timer)
        refreshRef.current = null
        controller.dispose()
        if (controllerRef.current === controller) controllerRef.current = null
      }
    }

    let stopScope = startScope()
    const unsubscribe = useRuntimeStore.subscribe(next => {
      // The store starts with the default runtime ID but no epoch. Its first
      // confirmed epoch is not a switch: an already pending list stays valid.
      const switched = next.runtimeId !== runtimeId ||
        (runtimeEpoch !== undefined && next.runtimeEpoch !== runtimeEpoch)
      runtimeId = next.runtimeId
      runtimeEpoch = next.runtimeEpoch
      if (switched) {
        stopScope()
        stopScope = startScope()
      }
    })
    return () => {
      unsubscribe()
      stopScope()
    }
  }, [])

  useEffect(() => {
    setError('')
    if (current) controllerRef.current?.present(current)
  }, [current?.key])

  const dismiss = () => {
    if (current && !busy) {
      openingFocusRef.current = false
      controllerRef.current?.dismiss(current)
    }
  }
  const open = async () => {
    const controller = controllerRef.current
    if (!current || !controller || busy) return
    setBusy(true)
    openingFocusRef.current = true
    const languageAtClick = localeRef.current
    setError('')
    try {
      const result = await controller.open(current)
      if (controllerRef.current === controller && result !== 'opened') {
        openingFocusRef.current = false
        if (result === 'stale') setError('common:featureInteractionExpired')
      }
    } catch {
      if (controllerRef.current === controller) {
        openingFocusRef.current = false
        setError('common:featureInteractionOpenFailed')
      }
    } finally {
      if (controllerRef.current === controller) {
        setBusy(false)
        if (current.source.locale && (current.source.isLatestLocale?.() === false || languageAtClick !== localeRef.current)) refreshRef.current?.()
      }
    }
  }

  if (!content) return null
  const dialogLocale = content.source.locale
  const dialogT = dialogLocale && dialogLocale !== locale
    ? (key: string, options?: Record<string, unknown>) => translateForLanguage(dialogLocale, key, options)
    : t
  return (
    <Dialog open={Boolean(current)} onOpenChange={isOpen => { if (!isOpen) dismiss() }}>
      <DialogContent
        className="sm:max-w-lg lg:max-w-lg xl:max-w-lg"
        showCloseButton={!busy}
        closeButtonLabel={dialogT('common:close')}
        lang={dialogLocale}
        aria-describedby="feature-interaction-description"
        onInteractOutside={event => event.preventDefault()}
        onEscapeKeyDown={event => { if (busy) event.preventDefault() }}
        onCloseAutoFocus={event => {
          // Opening a settings page owns the destination focus (including its API Key input).
          // Closing by cancellation retains the modal's normal focus restoration.
          if (openingFocusRef.current) event.preventDefault()
        }}
      >
        <DialogHeader>
          <DialogTitle>{content.request.title}</DialogTitle>
          <DialogDescription id="feature-interaction-description" className="whitespace-pre-wrap break-words">
            {content.request.message}
          </DialogDescription>
        </DialogHeader>
        <p className="text-sm text-muted-foreground">{dialogT('common:featureInteractionSource', { feature: content.source.name })}</p>
        {error && <p role="alert" className="text-sm text-destructive">{dialogT(error)}</p>}
        <DialogFooter>
          <Button variant="outline" onClick={dismiss} disabled={busy}>{dialogT('common:featureInteractionLater')}</Button>
          <Button onClick={() => void open()} disabled={busy}>{busy ? dialogT('common:featureInteractionOpening') : content.request.primaryAction.label}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
