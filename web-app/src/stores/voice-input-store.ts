import { create } from 'zustand'

/**
 * 产品已隐藏语音输入，只保留键盘输入。`mode` 仍保留给尚未挂载的旧语音组件做
 * 兼容投影，但本版本所有偏好入口都固定为键盘：磁盘里的旧 `voice` 值、其它
 * webview 的 storage 事件、旧组件显式传 `voice`，都不能把真实界面恢复成语音。
 */
export type VoiceInputMode = 'voice' | 'keyboard'

export type VoiceInput = {
  id: string
  sessionId: string
  targetId?: string
  runtimeEpoch?: string
  windowGeneration?: number
  text: string
}

/**
 * `error` 保留原始诊断文本（只进日志），界面文案由 `lib/voice-feedback.ts` 投影。
 * 这一条只在"识别到了但没发出去"时出现：那种失败必须带上识别原文——用户说过的
 * 话不能因为一次发送失败就消失。
 */
export type VoiceInputFailure = { kind: 'send'; text: string }

export type VoiceInputState = {
  mode: VoiceInputMode
  preferredMode: VoiceInputMode
  phase: 'idle' | 'listening' | 'recognizing' | 'error'
  error: string
  failure: VoiceInputFailure | null
  pending: VoiceInput[]
  readyId?: string
  recordingSessionId?: number
  nativeVoiceRevision?: string
}

/** 真实界面固定键盘输入；旧版本持久化的 voice 值一律不读。 */
export function readPreferredVoiceInputMode(): VoiceInputMode {
  return 'keyboard'
}

/**
 * 新建 webview（初次启动/重启的浮窗）从这里取初始值；输入方式恒为键盘，
 * 磁盘上的旧语音偏好不会参与。草稿、识别结果、录音会话号一概不持久化。
 */
export function initialVoiceInputState(): VoiceInputState {
  return {
    mode: 'keyboard',
    preferredMode: 'keyboard',
    phase: 'idle',
    error: '',
    failure: null,
    pending: [],
    readyId: undefined,
  }
}

export const useVoiceInputStore = create<VoiceInputState>(() => initialVoiceInputState())

/**
 * 偏好写入入口仍保留给未挂载旧组件调用，但本版本忽略入参、固定键盘，也不写
 * localStorage：旧版本或别的窗口无法再从这里读到 voice 并恢复语音布局。
 */
export function setVoiceInputModePreference(mode: VoiceInputMode) {
  // 入参只用于兼容旧调用签名；本版本固定键盘，不读取它。
  void mode
  useVoiceInputStore.setState({ mode: 'keyboard', preferredMode: 'keyboard' })
}

/**
 * 打开浮窗或一次会话结束时回到键盘；旧实现里的磁盘偏好读取与内存兼容值已删除，
 * 因此残留的 voice 态、外窗事件都不会在这里被还原成语音。
 */
export function applyVoiceInputModePreference() {
  useVoiceInputStore.setState({ mode: 'keyboard', preferredMode: 'keyboard' })
}
