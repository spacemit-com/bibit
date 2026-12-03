import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  applyVoiceInputModePreference,
  initialVoiceInputState,
  readPreferredVoiceInputMode,
  setVoiceInputModePreference,
  useVoiceInputStore,
} from '../voice-input-store'

const STORAGE_KEY = 'voice-input-mode'
const state = () => useVoiceInputStore.getState()

beforeEach(() => {
  localStorage.clear()
  useVoiceInputStore.setState({
    mode: 'keyboard',
    preferredMode: 'keyboard',
    phase: 'idle',
    error: '',
    failure: null,
    pending: [],
    readyId: undefined,
    recordingSessionId: undefined,
    nativeVoiceRevision: undefined,
  })
})

describe('浮窗输入方式固定键盘', () => {
  it('没有记录时默认键盘', () => {
    expect(readPreferredVoiceInputMode()).toBe('keyboard')
    expect(initialVoiceInputState()).toMatchObject({
      mode: 'keyboard',
      preferredMode: 'keyboard',
    })
  })

  it('显式切换接口忽略 voice 入参，固定键盘且不写盘', () => {
    setVoiceInputModePreference('voice')
    expect(state()).toMatchObject({ mode: 'keyboard', preferredMode: 'keyboard' })
    expect(localStorage.getItem(STORAGE_KEY)).toBeNull()

    setVoiceInputModePreference('keyboard')
    expect(state()).toMatchObject({ mode: 'keyboard', preferredMode: 'keyboard' })
    expect(localStorage.getItem(STORAGE_KEY)).toBeNull()
  })

  it('重启/新建 webview 固定键盘，旧键盘偏好不参与', () => {
    localStorage.setItem(STORAGE_KEY, 'keyboard')
    expect(initialVoiceInputState()).toMatchObject({
      mode: 'keyboard',
      preferredMode: 'keyboard',
      phase: 'idle',
      error: '',
      failure: null,
      pending: [],
    })
  })

  it('升级前落盘的 voice 偏好不会恢复语音，也不会被改写', () => {
    localStorage.setItem(STORAGE_KEY, 'voice')
    expect(readPreferredVoiceInputMode()).toBe('keyboard')
    expect(initialVoiceInputState()).toMatchObject({
      mode: 'keyboard',
      preferredMode: 'keyboard',
    })

    setVoiceInputModePreference('voice')
    applyVoiceInputModePreference()
    expect(state()).toMatchObject({ mode: 'keyboard', preferredMode: 'keyboard' })
    // 不读也不写旧键：即使磁盘还留着 voice，下一次启动仍按键盘处理。
    expect(localStorage.getItem(STORAGE_KEY)).toBe('voice')
  })

  it('残留语音/失败态应用偏好后回键盘，不读磁盘', () => {
    localStorage.setItem(STORAGE_KEY, 'voice')
    useVoiceInputStore.setState({ mode: 'voice', phase: 'listening' })
    applyVoiceInputModePreference()
    expect(state()).toMatchObject({ mode: 'keyboard', preferredMode: 'keyboard' })

    useVoiceInputStore.setState({ mode: 'keyboard', phase: 'error', error: 'NO_SPEECH' })
    applyVoiceInputModePreference()
    expect(state()).toMatchObject({
      mode: 'keyboard',
      preferredMode: 'keyboard',
      phase: 'error',
    })
  })

  it('存储不可用时仍默认键盘，读写失败也不阻断键盘兜底', () => {
    const getItem = vi
      .spyOn(Storage.prototype, 'getItem')
      .mockImplementation(() => {
        throw new Error('storage blocked')
      })
    try {
      expect(readPreferredVoiceInputMode()).toBe('keyboard')
      expect(initialVoiceInputState()).toMatchObject({
        mode: 'keyboard',
        preferredMode: 'keyboard',
      })
    } finally {
      getItem.mockRestore()
    }

    const setItem = vi
      .spyOn(Storage.prototype, 'setItem')
      .mockImplementation(() => {
        throw new Error('storage blocked')
      })
    try {
      expect(() => setVoiceInputModePreference('voice')).not.toThrow()
      expect(() => applyVoiceInputModePreference()).not.toThrow()
      expect(state()).toMatchObject({ mode: 'keyboard', preferredMode: 'keyboard' })
    } finally {
      setItem.mockRestore()
    }
  })

  it.each(['screenshot', 'KEYBOARD', '', '{"mode":"keyboard"}', 'voice'])(
    '存储里的值 %j 都按键盘处理，不让 UI 拿到语音布局',
    (value) => {
      localStorage.setItem(STORAGE_KEY, value)
      expect(readPreferredVoiceInputMode()).toBe('keyboard')
      expect(initialVoiceInputState()).toMatchObject({
        mode: 'keyboard',
        preferredMode: 'keyboard',
      })
    }
  )

  it('其它 webview 的 storage set/clear 事件不能恢复语音偏好或布局', () => {
    useVoiceInputStore.setState({ mode: 'keyboard', preferredMode: 'keyboard' })

    localStorage.setItem(STORAGE_KEY, 'voice')
    window.dispatchEvent(new StorageEvent('storage', { key: STORAGE_KEY }))
    expect(state()).toMatchObject({ mode: 'keyboard', preferredMode: 'keyboard' })

    localStorage.removeItem(STORAGE_KEY)
    window.dispatchEvent(new StorageEvent('storage', { key: null }))
    expect(state()).toMatchObject({ mode: 'keyboard', preferredMode: 'keyboard' })

    // 即便本窗口被旧组件临时写成语音，外窗事件也不能把它升级成偏好；
    // 下一次打开浮窗由 apply 统一回键盘。
    useVoiceInputStore.setState({ mode: 'voice', phase: 'listening', preferredMode: 'keyboard' })
    localStorage.setItem(STORAGE_KEY, 'voice')
    window.dispatchEvent(new StorageEvent('storage', { key: STORAGE_KEY }))
    expect(state()).toMatchObject({
      mode: 'voice',
      phase: 'listening',
      preferredMode: 'keyboard',
    })
    applyVoiceInputModePreference()
    expect(state()).toMatchObject({ mode: 'keyboard', preferredMode: 'keyboard' })
  })
})
