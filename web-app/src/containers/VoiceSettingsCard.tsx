import { invoke } from '@tauri-apps/api/core'
import { useState } from 'react'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { Button } from '@/components/ui/button'
import { Card, CardItem } from '@/containers/Card'
import { Switch } from '@/components/ui/switch'
import { useTranslation } from '@/i18n/react-i18next-compat'
import {
  beginSwitchIntent,
  clearSwitchIntent,
  applyVoiceEvent,
  isVoiceTransportError,
  recordVoiceStatus,
  recordVoiceStatusUnavailable,
  useVoiceServiceState,
  useVoiceStatusStore,
  VOICE_SERVICE_MESSAGE_KEYS,
  type VoiceStatus,
} from '@/stores/voice-status-store'
import { cn } from '@/lib/utils'
import { ChevronsUpDown } from 'lucide-react'
import { IconLoader2, IconRefresh } from '@tabler/icons-react'

// 界面只暴露档位：服务端的 kws_threshold 是概率阈值，越低越灵敏，直接给用户看数值
// 会把方向说反（BIT-CONFIG-03 的备注已确认这一点）。阈值只用于与状态比对。
const SENSITIVITY_LEVELS = [
  { value: 0.2, key: 'settings:general.sensitivityLow' },
  { value: 0.12, key: 'settings:general.sensitivityMedium' },
  { value: 0.08, key: 'settings:general.sensitivityHigh' },
] as const

// 识别语言取值与语音服务一致（`auto` 或 zh/en/yue/ja/ko 的逗号列表）。列表里给出的是
// 用户实际会选的几种；其余组合（如三语）走服务端也合法，只是界面不铺那么多格。
const LANGUAGE_OPTIONS = [
  { value: 'auto', key: 'settings:general.languageAuto' },
  { value: 'zh', key: 'settings:general.languageZh' },
  { value: 'en', key: 'settings:general.languageEn' },
  { value: 'zh,en', key: 'settings:general.languageZhEn' },
  { value: 'yue', key: 'settings:general.languageYue' },
  { value: 'ja', key: 'settings:general.languageJa' },
  { value: 'ko', key: 'settings:general.languageKo' },
] as const

const SWITCH_ERROR_KEYS: Record<string, string> = {
  ASR_MODEL_SWITCH_FAILED: 'settings:general.voiceSwitchFailed',
  ASR_MODEL_FILES_MISSING: 'settings:general.voiceSwitchFilesMissing',
  ASR_MODEL_PERSIST_FAILED: 'settings:general.voiceSwitchPersistFailed',
  ASR_INIT_FAILED: 'settings:general.voiceSwitchInitFailed',
  UNSUPPORTED_ASR_MODEL: 'settings:general.voiceSwitchUnsupported',
  SWITCH_UNCONFIRMED: 'settings:general.voiceSwitchTimeout',
  SWITCH_PERSIST_FAILED: 'settings:general.voiceSwitchPersistWarning',
  AUDIO_OPEN_FAILED: 'settings:general.voiceAudioOpenFailed',
  LANGUAGE_PERSIST_FAILED: 'settings:general.languagePersistFailed',
}

export default function VoiceSettingsCard() {
  const { t } = useTranslation()
  // 状态由 VoiceStatusBridge 统一订阅与探测，本卡片只做投影渲染。
  const status = useVoiceStatusStore((state) => state.status)
  const switching = useVoiceStatusStore((state) => state.switching)
  const switchError = useVoiceStatusStore((state) => state.switchError)
  const switchIntent = useVoiceStatusStore((state) => state.switchIntent)
  const serviceState = useVoiceServiceState()
  const [busy, setBusy] = useState(false)
  const [errorText, setErrorText] = useState('')

  // 模型 ID 由 Gateway 返回；不猜测已知模型，不把在途目标当作生效值。
  const activeModel =
    serviceState !== 'offline' && status?.asr_model_type
      ? status.asr_model_type
      : t('settings:general.asrModelUnavailable')
  // 服务端报的阈值未必正好等于某一档（用户可能直接改过配置文件，或以后档位调整过）。
  // 对不上时显示原始值，既不猜最近档、也不回落默认档——回落会让界面报出一个既不是
  // 用户选的、也不是实际生效的档位（实测 0.30 曾被显示成「中（默认）」）。
  const activeSensitivity =
    SENSITIVITY_LEVELS.find((level) => level.value === status?.kws_threshold) ?? null
  const sensitivityLabel = activeSensitivity
    ? t(activeSensitivity.key)
    : typeof status?.kws_threshold === 'number'
      ? t('settings:general.sensitivityCustom', { value: status.kws_threshold })
      : t(SENSITIVITY_LEVELS[1].key)

  const audioSources = useVoiceStatusStore((state) => state.audioSources)
  const activeSource = status?.audio_source ?? 'default'
  // 对不上任何一档说明配置被手工改过（或以后加了语言）：显示原值，既不猜最近的一档、
  // 也不回落默认——回落会让界面报出一个既不是用户选的、也不是生效中的语言。
  const activeLanguage = LANGUAGE_OPTIONS.find(
    (option) => option.value === status?.qwen3_language
  )
  const languageLabel = activeLanguage
    ? t(activeLanguage.key)
    : status?.qwen3_language
      ? t('settings:general.languageCustom', { value: status.qwen3_language })
      : t('settings:general.languageUnknown')
  const sourceOptions = [
    { value: 'default', label: t('settings:general.micDeviceDefault') },
    ...audioSources.map((source) => ({
      value: source.name,
      label: source.description || source.name,
    })),
    // 配置里指定的设备当前不在枚举列表里（被拔掉或改了名）：把它保留在选项里，
    // 否则下拉会显示成别的设备，用户会以为自己选的就是当前生效的那个。
    ...(activeSource !== 'default' && !audioSources.some((s) => s.name === activeSource)
      ? [{ value: activeSource, label: activeSource }]
      : []),
  ]
  const activeSourceOption =
    sourceOptions.find((option) => option.value === activeSource) ?? sourceOptions[0]
  // 开关按字段提交意图，两个开关各自乐观显示，因此在途时不再禁用：
  // 禁用只会把连点变成「点了没反应」。
  const serviceUnavailable = !status || serviceState === 'offline'
  const wakeChecked = switchIntent?.wake?.value ?? status?.wake ?? false
  const asrChecked = switchIntent?.asr?.value ?? status?.asr ?? false
  const switchApplying = !!switchIntent
  // 跨版本：只认服务端声明的能力位，不去猜「有没有 desired」这种实现细节。
  // 旧服务端对缺失字段取默认 true，只发一个字段会把它当作「另一个开关也要打开」，
  // 所以不支持字段级提交的服务端必须退回全量提交。
  const supportsFieldIntents = status?.partial_switches === true

  const noteInvokeFailure = (error: unknown) => {
    const message = String(error)
    setErrorText(message)
    // 连接层失败要落到服务可用性上；会话级错误保持原文，别被一句"未连接"盖掉。
    if (isVoiceTransportError(message)) {
      recordVoiceStatusUnavailable()
      return
    }
    // 未确认（例如命令超时）：保持现有状态，读一次快照对账，不假装服务掉线。
    void invoke<VoiceStatus>('voice_tool_get_status')
      .then((snapshot) => recordVoiceStatus(snapshot))
      .catch(() => {})
  }

  // 只提交被点击的字段 + request_id：不再用可能过期的快照拼装另一个开关。
  const sendSwitchIntent = async (field: 'wake' | 'asr', enabled: boolean) => {
    const requestId = `sw-${Date.now().toString(36)}-${field}`
    beginSwitchIntent(field, enabled, requestId)
    setErrorText('')
    const payload: Record<string, unknown> = supportsFieldIntents
      // Tauri 命令参数按 camelCase 映射（本仓库既有约定），传 request_id 会被
      // 当成「未提供」静默丢弃，关联链路会整条断掉。
      ? { [field]: enabled, requestId }
      : {
          wake: field === 'wake' ? enabled : (status?.wake ?? false),
          asr: field === 'asr' ? enabled : (status?.asr ?? false),
        }
    try {
      await invoke('voice_tool_set_switches', payload)
    } catch (error) {
      noteInvokeFailure(error)
      clearSwitchIntent(field)
    }
  }

  // 灵敏度没有服务端回执可等：`set_thresholds` 是 Sent 语义，下一次 `get_status`
  // 才会带回新值。先本地投影出用户点的那一档，失败再回滚，否则按钮看起来"没反应"。
  const setSensitivity = async (threshold: number) => {
    if (serviceUnavailable || busy) return
    if (status?.kws_threshold === threshold) return
    const previous = status?.kws_threshold
    if (status) recordVoiceStatus({ ...status, kws_threshold: threshold })
    setBusy(true)
    setErrorText('')
    try {
      await invoke('voice_tool_set_kws_threshold', { threshold })
    } catch (error) {
      if (status && previous !== undefined) {
        recordVoiceStatus({ ...status, kws_threshold: previous })
      }
      noteInvokeFailure(error)
    } finally {
      setBusy(false)
    }
  }

  // 与灵敏度同一套路：`set_audio_source` 也是 Sent 语义、没有回执，先本地投影出
  // 用户选的设备（并发一次采集重建），失败再回滚到上一个值。
  const setAudioSource = async (source: string) => {
    if (serviceUnavailable || busy) return
    if (source === activeSource) return
    const previous = status?.audio_source
    if (status) recordVoiceStatus({ ...status, audio_source: source })
    setBusy(true)
    setErrorText('')
    try {
      await invoke('voice_tool_set_audio_source', { source })
    } catch (error) {
      if (status && previous !== undefined) {
        recordVoiceStatus({ ...status, audio_source: previous })
      }
      noteInvokeFailure(error)
    } finally {
      setBusy(false)
    }
  }

  // 显示服务端确认的语言，不能把命令写入 socket 当成设置已经生效。
  const setLanguage = async (language: string) => {
    if (serviceUnavailable || busy) return
    if (status?.qwen3_language === language) return
    setBusy(true)
    setErrorText('')
    try {
      // 状态只由事件桥更新，迟到的 invoke 回执不能覆盖更晚的服务广播。
      await invoke('voice_tool_set_language', { language })
    } catch (error) {
      noteInvokeFailure(error)
    } finally {
      setBusy(false)
    }
  }

  // 设备清单由服务端枚举，且只在 `get_status` 的回执里发出——界面重问一次才拿得到最新
  // 的那份（否则要等下一次心跳）。空清单按服务端语义就是「当前没有可选设备」。
  const refreshAudioSources = async () => {
    if (serviceUnavailable || busy) return
    setBusy(true)
    setErrorText('')
    const previousSources = useVoiceStatusStore.getState().audioSources
    try {
      const sources = await invoke<unknown>('voice_tool_get_audio_sources')
      // 请求期间收到新广播时优先保留广播，避免迟到回执覆盖新清单。
      if (useVoiceStatusStore.getState().audioSources === previousSources && Array.isArray(sources)) {
        applyVoiceEvent({ event: 'audio_sources', sources })
      }
    } catch (error) {
      noteInvokeFailure(error)
    } finally {
      setBusy(false)
    }
  }

  // 切换中比"模型加载中"更具体，优先说目标引擎；连接层错误在 ready 时顶掉常规文案。
  const serviceDescription = switching
    ? t('settings:general.voiceSwitching', {
        model: switching.target,
      })
    : switchApplying
      ? t('settings:general.voiceSwitchApplying')
    : errorText && serviceState === 'ready'
      ? errorText
      : t(VOICE_SERVICE_MESSAGE_KEYS[serviceState])

  // 服务端报回来的切换失败要带上原因；连接层失败已经由描述行说明，不重复告警。
  const switchAlert = switchError
    ? t(SWITCH_ERROR_KEYS[switchError.code] ?? 'settings:general.voiceSwitchFailed', {
        model: activeModel,
        reason: switchError.detail.trim() || t('settings:general.voiceSwitchNoReason'),
      })
    : ''

  return (
    <Card title={t('settings:general.voice')}>
      {switchAlert && (
        <p
          role="alert"
          className="mb-3 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive"
        >
          {switchAlert}
        </p>
      )}
      <CardItem
        title={t('settings:general.voiceService')}
        description={serviceDescription}
        className="items-center flex-row gap-y-2"
      />
      <CardItem
        title={t('settings:general.wakeSwitch')}
        description={t('settings:general.wakeSwitchDesc')}
        className="items-center flex-row gap-y-2"
        actions={
          <Switch
            aria-label={t('settings:general.wakeSwitch')}
            checked={wakeChecked}
            disabled={serviceUnavailable}
            aria-busy={!!switchIntent?.wake}
            onCheckedChange={(enabled) => sendSwitchIntent('wake', enabled)}
          />
        }
      />
      <CardItem
        title={t('settings:general.asrSwitch')}
        description={t('settings:general.asrSwitchDesc')}
        className="items-center flex-row gap-y-2"
        actions={
          <Switch
            aria-label={t('settings:general.asrSwitch')}
            checked={asrChecked}
            disabled={serviceUnavailable}
            aria-busy={!!switchIntent?.asr}
            onCheckedChange={(enabled) => sendSwitchIntent('asr', enabled)}
          />
        }
      />
      <CardItem
        title={t('settings:general.asrModel')}
        description={t('settings:general.asrModelDesc')}
        className="items-center flex-row gap-y-2"
        classNameWrapperAction="max-w-[50%] min-w-0 shrink"
        actions={
          <span
            aria-label={t('settings:general.asrModel')}
            className="block min-w-0 break-all text-sm text-muted-foreground"
          >
            {activeModel}
          </span>
        }
      />
      <CardItem
        title={t('settings:general.sensitivity')}
        description={t('settings:general.sensitivityDesc')}
        className="items-center flex-row gap-y-2"
        actions={
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                variant="outline"
                size="sm"
                className="w-full justify-between"
                disabled={serviceUnavailable || busy}
                aria-busy={busy}
                aria-label={t('settings:general.sensitivity')}
              >
                {sensitivityLabel}
                <ChevronsUpDown className="size-4 shrink-0 text-muted-foreground ml-2" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-56">
              {SENSITIVITY_LEVELS.map((level) => (
                <DropdownMenuItem
                  key={level.value}
                  className={cn(
                    'cursor-pointer my-0.5',
                    activeSensitivity?.value === level.value &&
                      'bg-secondary-foreground/8'
                  )}
                  onClick={() => setSensitivity(level.value)}
                >
                  {t(level.key)}
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
        }
      />
      <CardItem
        title={t('settings:general.asrLanguage')}
        description={t('settings:general.asrLanguageDesc')}
        className="items-center flex-row gap-y-2"
        actions={
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                variant="outline"
                size="sm"
                className="w-full justify-between"
                disabled={serviceUnavailable || busy}
                aria-busy={busy}
                aria-label={t('settings:general.asrLanguage')}
              >
                {languageLabel}
                <ChevronsUpDown className="size-4 shrink-0 text-muted-foreground ml-2" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-56">
              {LANGUAGE_OPTIONS.map((option) => (
                <DropdownMenuItem
                  key={option.value}
                  className={cn(
                    'cursor-pointer my-0.5',
                    activeLanguage?.value === option.value && 'bg-secondary-foreground/8'
                  )}
                  onClick={() => setLanguage(option.value)}
                >
                  {t(option.key)}
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
        }
      />
      <CardItem
        title={t('settings:general.micDevice')}
        description={
          audioSources.length === 0
            ? t('settings:general.micDeviceEmpty')
            : t('settings:general.micDeviceDesc')
        }
        className="items-center flex-row gap-y-2"
        actions={
          <div className="flex items-center gap-2">
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  variant="outline"
                  size="sm"
                  className="w-full justify-between"
                  disabled={serviceUnavailable || busy}
                  aria-busy={busy}
                  aria-label={t('settings:general.micDevice')}
                >
                  <span className="truncate">{activeSourceOption.label}</span>
                  <ChevronsUpDown className="size-4 shrink-0 text-muted-foreground ml-2" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-64">
                {sourceOptions.map((option) => (
                  <DropdownMenuItem
                    key={option.value}
                    className={cn(
                      'cursor-pointer my-0.5',
                      activeSource === option.value && 'bg-secondary-foreground/8'
                    )}
                    onClick={() => setAudioSource(option.value)}
                  >
                    <span className="truncate">{option.label}</span>
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
            {/* 设备会热插拔：刷新就是让服务端重新枚举一次，不重启语音服务。 */}
            <Button
              variant="ghost"
              size="icon-sm"
              disabled={serviceUnavailable || busy}
              aria-label={t('settings:general.micDeviceRefresh')}
              onClick={refreshAudioSources}
            >
              {busy ? (
                <IconLoader2 className="size-4 animate-spin" />
              ) : (
                <IconRefresh className="size-4 opacity-70" />
              )}
            </Button>
          </div>
        }
      />
    </Card>
  )
}
