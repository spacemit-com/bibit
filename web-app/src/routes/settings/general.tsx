import { createFileRoute } from '@tanstack/react-router'
import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { route } from '@/constants/routes'
import SettingsMenu from '@/containers/SettingsMenu'
import HeaderPage from '@/containers/HeaderPage'
import { Switch } from '@/components/ui/switch'
import { Button } from '@/components/ui/button'
import { Card, CardItem } from '@/containers/Card'
import { useTranslation } from '@/i18n/react-i18next-compat'
import { useEffect, useRef, useState } from 'react'
import { useServiceHub } from '@/hooks/useServiceHub'
import {
  IconFolder,
  IconLogs,
  IconCopy,
} from '@tabler/icons-react'
import { AlertTriangle } from 'lucide-react'
import { toast } from 'sonner'
import { nativeErrorDetail } from '@/lib/text-language'
import { Input } from '@/components/ui/input'
import LanguageSwitcher from '@/containers/LanguageSwitcher'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { isSessionBusy, useChatSessions } from '@/stores/chat-session-store'
import { useRuntimeStore } from '@/stores/runtime-store'
import type { RuntimeSession } from '@/lib/runtime-contract'

type DesktopIntegrationStatus = {
  residentEnabled: boolean
  autostartEnabled: boolean
  autostartRegistered: boolean
  popupGeometry: PopupGeometry
}

type PopupGeometry = {
  screenIndex: number
  width: number
  height: number
  rightMargin: number
  bottomMargin: number
}

type DeliveryInformation = {
  productVersion: string
  buildVersion: string
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const Route = createFileRoute(route.settings.general as any)({
  component: General,
})

/**
 * 是否存在在途任务：关闭 BiBit 会退出界面，任务去向随 Runtime 能力而定，所以先问一句。
 * Runtime 会话视图是权威口径；不走 Runtime 的旧路径看本地 chat store。
 */
async function hasInFlightWork(): Promise<boolean> {
  const chat = useChatSessions.getState()
  if (
    Object.values(chat.sessions).some(isSessionBusy) ||
    Object.keys(chat.mirroredRuns).length > 0
  ) {
    return true
  }
  if (!useRuntimeStore.getState().enabled) return false
  try {
    const sessions = await invoke<RuntimeSession[]>('runtime_sessions_list')
    return sessions.some((session) => Boolean(session.running || session.waiting))
  } catch {
    // 读不到 Runtime 时不拦关闭，本地忙碌信号已经问过了。
    return false
  }
}

function General() {
  const { t } = useTranslation()
  const serviceHub = useServiceHub()
  // 退出时的在途任务去向由主动 Runtime 决定：声明了 detached_runs 的会在后台跑完。
  const detachedRuns = useRuntimeStore((state) => state.capabilities.detachedRuns)

  const openFileTitle = (): string => {
    return t('settings:general.openContainingFolder')
  }
  const [janDataFolder, setJanDataFolder] = useState<string | undefined>()
  const [desktopIntegration, setDesktopIntegration] =
    useState<DesktopIntegrationStatus | null>(null)
  const [desktopIntegrationLoading, setDesktopIntegrationLoading] =
    useState(false)
  const [residentDisablePrompt, setResidentDisablePrompt] = useState(false)
  const geometryRevision = useRef(0)
  const [popupGeometry, setPopupGeometry] = useState<PopupGeometry | null>(null)
  const [deliveryInformation, setDeliveryInformation] =
    useState<DeliveryInformation>({
      productVersion: IS_TAURI ? '' : VERSION,
      buildVersion: IS_TAURI ? '' : 'development',
    })

  useEffect(() => {
    const fetchDataFolder = async () => {
      const path = await serviceHub.app().getJanDataFolder()
      setJanDataFolder(path)
    }

    fetchDataFolder()
  }, [serviceHub])

  useEffect(() => {
    if (!IS_TAURI) return
    invoke<DeliveryInformation>('get_delivery_information')
      .then(setDeliveryInformation)
      .catch((error) =>
        toast.error(t('settings:general.deliveryInfoError'), {
          description: nativeErrorDetail(error),
        })
      )
  }, [t])

  useEffect(() => {
    if (!IS_TAURI) return
    let disposed = false
    let latestGeometry: PopupGeometry | undefined
    let unlisten: (() => void) | undefined
    void listen<{ popupGeometry: PopupGeometry }>('desktop-integration-geometry-changed', ({ payload }) => {
      if (disposed) return
      geometryRevision.current += 1
      latestGeometry = payload.popupGeometry
      setDesktopIntegration((status) => status ? { ...status, popupGeometry: payload.popupGeometry } : status)
      setPopupGeometry(payload.popupGeometry)
    }).then((stop) => {
      if (disposed) stop()
      else unlisten = stop
    }).catch((error) => console.error('无法订阅浮窗尺寸设置', error))
    const requestRevision = geometryRevision.current
    invoke<DesktopIntegrationStatus>('desktop_integration_status')
      .then((status) => {
        if (disposed) return
        setDesktopIntegration((current) => geometryRevision.current === requestRevision ? status : {
          ...status, popupGeometry: latestGeometry ?? current?.popupGeometry ?? status.popupGeometry,
        })
        if (geometryRevision.current === requestRevision) setPopupGeometry(status.popupGeometry)
      })
      .catch((error) =>
        toast.error(t('settings:general.desktopIntegrationError'), {
          description: nativeErrorDetail(error),
        })
      )
    return () => { disposed = true; unlisten?.() }
  }, [t])

  const updateDesktopIntegration = async (
    command:
      | 'desktop_integration_set_resident'
      | 'desktop_integration_set_autostart',
    enabled: boolean
  ) => {
    setDesktopIntegrationLoading(true)
    try {
      const status = await invoke<DesktopIntegrationStatus>(command, {
        enabled,
      })
      setDesktopIntegration(status)
      toast.success(t('settings:general.desktopIntegrationSaved'))
    } catch (error) {
      toast.error(t('settings:general.desktopIntegrationError'), {
        description: nativeErrorDetail(error),
      })
    } finally {
      setDesktopIntegrationLoading(false)
    }
  }

  const requestResidentChange = async (enabled: boolean) => {
    if (enabled || !(await hasInFlightWork())) {
      await updateDesktopIntegration('desktop_integration_set_resident', enabled)
      return
    }
    setResidentDisablePrompt(true)
  }

  const savePopupGeometry = async () => {
    if (!desktopIntegration || !popupGeometry) return
    const requestRevision = geometryRevision.current
    setDesktopIntegrationLoading(true)
    try {
      const status = await invoke<DesktopIntegrationStatus>(
        'desktop_integration_set_popup_geometry',
        popupGeometry
      )
      if (geometryRevision.current === requestRevision) {
        setDesktopIntegration(status)
        setPopupGeometry(status.popupGeometry)
      }
      toast.success(t('settings:general.popupGeometrySaved'))
    } catch (error) {
      const saved = await invoke<DesktopIntegrationStatus>('desktop_integration_status').catch(() => null)
      if (geometryRevision.current === requestRevision) {
        if (saved) {
          setDesktopIntegration(saved)
          setPopupGeometry(saved.popupGeometry)
        } else {
          setPopupGeometry(desktopIntegration.popupGeometry)
        }
      }
      toast.error(t('settings:general.popupGeometryError'), {
        description: nativeErrorDetail(error),
      })
    } finally {
      setDesktopIntegrationLoading(false)
    }
  }

  const handleOpenLogs = async () => {
    try {
      await serviceHub.window().openLogsWindow()
    } catch (error) {
      console.error('Failed to open logs window:', error)
    }
  }

  const copyDeliveryVersion = async () => {
    try {
      await navigator.clipboard.writeText(
        `BiBit ${deliveryInformation.productVersion}\n${deliveryInformation.buildVersion}`
      )
      toast.success(t('settings:general.versionCopied'))
    } catch (error) {
      toast.error(t('settings:general.copyVersionError'), {
        description: nativeErrorDetail(error),
      })
    }
  }

  return (
    <div className="flex flex-col h-svh w-full">
      <HeaderPage>
        <div className="flex items-center gap-2 w-full">
          <span className='font-medium text-base font-studio'>{t('common:settings')}</span>
        </div>
      </HeaderPage>
      <div className="flex h-[calc(100%-60px)]">
        <SettingsMenu />
        <div className="p-4 pt-0 w-full overflow-y-auto">
          <div className="flex flex-col justify-between gap-4 gap-y-3 w-full md:w-4/5 xl:w-4/6 mx-auto">

            {/* General */}
            <Card title={t('common:general')}>
              <CardItem
                title={t('settings:general.appVersion')}
                actions={
                  <div className="flex items-center gap-2">
                    <span className="text-foreground font-medium">
                      {deliveryInformation.productVersion
                        ? `v${deliveryInformation.productVersion}`
                        : '—'}
                    </span>
                    <span className="text-xs text-muted-foreground">
                      {deliveryInformation.buildVersion || '—'}
                    </span>
                    <Button
                      variant="ghost"
                      size="icon"
                      aria-label={t('settings:general.copyVersion')}
                      disabled={
                        !deliveryInformation.productVersion ||
                        !deliveryInformation.buildVersion
                      }
                      onClick={() => void copyDeliveryVersion()}
                    >
                      <IconCopy size={14} />
                    </Button>
                  </div>
                }
              />
              <CardItem
                title={t('common:language')}
                actions={<LanguageSwitcher />}
              />
            </Card>

            {IS_TAURI && desktopIntegration && (
              <Card title={t('settings:general.desktopIntegration')}>
                <CardItem
                  title={t('settings:general.residentMode')}
                  description={t('settings:general.residentModeDesc')}
                  className="items-center flex-row gap-y-2"
                  actions={
                    <Switch
                      aria-label={t('settings:general.residentMode')}
                      checked={desktopIntegration.residentEnabled}
                      disabled={desktopIntegrationLoading}
                      onCheckedChange={(enabled) => void requestResidentChange(enabled)}
                    />
                  }
                />
                <CardItem
                  title={t('settings:general.autostart')}
                  description={t('settings:general.autostartDesc')}
                  className="items-center flex-row gap-y-2"
                  actions={
                    <Switch
                      aria-label={t('settings:general.autostart')}
                      checked={
                        desktopIntegration.autostartEnabled &&
                        desktopIntegration.autostartRegistered
                      }
                      disabled={
                        desktopIntegrationLoading ||
                        !desktopIntegration.residentEnabled
                      }
                      onCheckedChange={(enabled) =>
                        updateDesktopIntegration(
                          'desktop_integration_set_autostart',
                          enabled
                        )
                      }
                    />
                  }
                />
                {popupGeometry && (
                  <CardItem
                    title={t('settings:general.popupGeometry')}
                    description={t('settings:general.popupGeometryDesc')}
                    className="items-center flex-row gap-y-2"
                    actions={
                      <div className="flex flex-wrap items-center justify-end gap-2">
                        {(
                          [
                            ['width', 'popupWidth'],
                            ['height', 'popupHeight'],
                          ] as const
                        ).map(([field, label]) => (
                          <Input
                            key={field}
                            type="number"
                            aria-label={t(`settings:general.${label}`)}
                            className="h-8 w-20"
                            min={field === 'width' ? 300 : 400}
                            max={field === 'width' ? 600 : 800}
                            value={popupGeometry[field]}
                            disabled={desktopIntegrationLoading}
                            onChange={(event) =>
                              setPopupGeometry({
                                ...popupGeometry,
                                [field]: Number(event.target.value),
                              })
                            }
                          />
                        ))}
                        <Button
                          variant="outline"
                          size="sm"
                          disabled={desktopIntegrationLoading}
                          onClick={() => void savePopupGeometry()}
                        >
                          {t('common:save')}
                        </Button>
                      </div>
                    }
                  />
                )}
              </Card>
            )}

            <Card title={t('settings:dataFolder.appLogs')}>
              <CardItem
                title={t('settings:dataFolder.appLogs', {
                  ns: 'settings',
                })}
                description={t('settings:dataFolder.appLogsDesc')}
                className="items-start flex-row gap-y-2"
                actions={
                  <div className="flex items-center gap-2">
                    <Button
                      variant="outline"
                      size="sm"
                      className="p-0"
                      onClick={async () => {
                        if (janDataFolder) {
                          try {
                            const logsPath = await serviceHub.path().join(
                              janDataFolder,
                              'logs'
                            )
                            await serviceHub.opener().revealItemInDir(logsPath)
                          } catch (error) {
                            console.error(
                              'Failed to reveal logs folder:',
                              error
                            )
                          }
                        }
                      }}
                      title={t('settings:general.revealLogs')}
                    >
                      <IconFolder
                        size={12}
                        className="text-muted-foreground"
                      />
                      <span>{openFileTitle()}</span>
                    </Button>
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={handleOpenLogs}
                      title={t('settings:dataFolder.appLogs')}
                    >
                      <IconLogs size={12} className="text-muted-foreground" />
                      <span>{t('settings:general.openLogs')}</span>
                    </Button>
                  </div>
                }
              />
            </Card>

            {residentDisablePrompt && (
              <Dialog
                open
                onOpenChange={(open) => !open && setResidentDisablePrompt(false)}
              >
                <DialogContent showCloseButton={false}>
                  <DialogHeader>
                    <div className="flex items-start gap-3">
                      <AlertTriangle className="size-4 shrink-0 text-destructive" />
                      <div>
                        <DialogTitle>
                          {t('settings:general.residentDisableTitle')}
                        </DialogTitle>
                        <DialogDescription className="mt-1 text-main-view-fg/70">
                          {t(
                            detachedRuns
                              ? 'settings:general.residentDisableDesc'
                              : 'settings:general.residentDisableInterruptDesc'
                          )}
                        </DialogDescription>
                      </div>
                    </div>
                  </DialogHeader>
                  <DialogFooter className="flex flex-col gap-2 sm:flex-row sm:justify-end">
                    <Button
                      variant="link"
                      disabled={desktopIntegrationLoading}
                      onClick={() => setResidentDisablePrompt(false)}
                    >
                      {t('common:cancel')}
                    </Button>
                    <Button
                      variant="link"
                      disabled={desktopIntegrationLoading}
                      className="border border-destructive/30 !px-2 text-destructive"
                      onClick={() => {
                        setResidentDisablePrompt(false)
                        void updateDesktopIntegration(
                          'desktop_integration_set_resident',
                          false
                        )
                      }}
                    >
                      {t('settings:general.residentDisableConfirm')}
                    </Button>
                  </DialogFooter>
                </DialogContent>
              </Dialog>
            )}

          </div>
        </div>
      </div>
    </div>
  )
}
