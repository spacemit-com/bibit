import { act, fireEvent, render, screen } from '@testing-library/react'
import '@testing-library/jest-dom'
import { beforeEach, expect, it, vi } from 'vitest'
const h = vi.hoisted(() => ({ invoke: vi.fn().mockResolvedValue(undefined) }))
vi.mock('@tauri-apps/api/core', () => ({ invoke: h.invoke }))
vi.mock('@/components/VoiceBall', () => ({ VoiceBall: ({ onActivate, label, mode }: { onActivate: () => void; label: string; mode: string }) => <button onClick={onActivate} data-mode={mode}>{label}</button> }))
import { VoiceComposer } from '../VoiceComposer'
import {
  applyVoiceInputModePreference,
  setVoiceInputModePreference,
  useVoiceInputStore,
} from '@/stores/voice-input-store'
import { useVoiceStatusStore } from '@/stores/voice-status-store'
const MODE_STORAGE_KEY = 'voice-input-mode'
beforeEach(() => {
  h.invoke.mockClear()
  localStorage.clear()
  useVoiceInputStore.setState({ mode: 'voice', preferredMode: 'voice', phase: 'idle', error: '', failure: null, pending: [] })
  useVoiceStatusStore.setState({ status: null, offline: false })
})
it('switches input layout without unmounting the draft or opening another window', async () => {
  render(<VoiceComposer><input aria-label="草稿" defaultValue="保留文字" /></VoiceComposer>)
  await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Switch to keyboard input' })))
  expect(screen.getByRole('textbox', { name: '草稿' })).toHaveValue('保留文字')
  expect(h.invoke).toHaveBeenCalledWith('voice_tool_cancel_current')
  // 键盘化策略：显式切换也不写盘，偏好固定键盘。
  expect(localStorage.getItem(MODE_STORAGE_KEY)).toBeNull()
  expect(useVoiceInputStore.getState().preferredMode).toBe('keyboard')

  // 未挂载旧组件内部仍可渲染语音布局；直接写临时态模拟旧界面。
  act(() => useVoiceInputStore.setState({ mode: 'voice' }))
  expect(screen.getByLabelText('草稿')).toHaveValue('保留文字')
  expect(screen.getByRole('button', { name: 'Switch to keyboard input' })).toBeInTheDocument()

  await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Start voice input' })))
  expect(h.invoke).toHaveBeenCalledWith('voice_tool_start_manual_asr')
  // 即使旧组件请求语音，偏好仍是键盘且不落盘。
  expect(localStorage.getItem(MODE_STORAGE_KEY)).toBeNull()
  expect(useVoiceInputStore.getState().preferredMode).toBe('keyboard')
  expect(screen.getByLabelText('草稿')).toHaveValue('保留文字')
  expect(h.invoke).not.toHaveBeenCalledWith('open_main_window')
})
it('prioritizes listening over execution and exposes stop', () => {
  useVoiceInputStore.setState({ phase: 'listening' })
  const stop = vi.fn()
  render(<VoiceComposer busy onStop={stop}><input /></VoiceComposer>)
  expect(screen.getByRole('button', { name: 'Stop recording' })).toHaveAttribute('data-mode', 'listening')
  fireEvent.click(screen.getByRole('button', { name: 'Stop running' }))
  expect(stop).toHaveBeenCalledOnce()
})

it.each(['listening', 'recognizing'] as const)('截图键盘态在 %s 时转回语音，取消当前录音并恢复原生语音模式', async phase => {
  useVoiceInputStore.setState({ mode: 'keyboard', phase })
  render(<VoiceComposer><input aria-label="草稿" defaultValue="截图草稿" /></VoiceComposer>)
  await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Stop recording' })))
  expect(useVoiceInputStore.getState()).toMatchObject({ mode: 'voice', phase: 'idle' })
  expect(h.invoke).toHaveBeenCalledWith('voice_tool_cancel_current', { resumeVoiceMode: true })
  expect(h.invoke).not.toHaveBeenCalledWith('voice_tool_start_manual_asr')
  expect(screen.getByLabelText('草稿')).toHaveValue('截图草稿')
  // 停止录音只恢复界面，不该顺手改写偏好。
  expect(localStorage.getItem(MODE_STORAGE_KEY)).toBeNull()
})

it('真实唤醒临时进入语音后点“停止录音”，不把 voice 写成偏好', async () => {
  // 用户偏好键盘；一次真实唤醒把界面临时切成语音/聆听。
  setVoiceInputModePreference('keyboard')
  useVoiceInputStore.setState({ mode: 'voice', phase: 'listening' })
  render(<VoiceComposer><input aria-label="草稿" /></VoiceComposer>)
  await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Stop recording' })))
  expect(h.invoke).toHaveBeenCalledWith('voice_tool_cancel_current', { resumeVoiceMode: true })
  expect(h.invoke).not.toHaveBeenCalledWith('voice_tool_start_manual_asr')
  // 界面回到语音（这次录音的事实），但偏好仍是键盘；偏好 API 不再落盘。
  expect(useVoiceInputStore.getState()).toMatchObject({
    mode: 'voice',
    phase: 'idle',
    preferredMode: 'keyboard',
  })
  expect(localStorage.getItem(MODE_STORAGE_KEY)).toBeNull()
  // 下次打开浮窗仍按偏好回到键盘。
  act(() => applyVoiceInputModePreference())
  expect(useVoiceInputStore.getState().mode).toBe('keyboard')
})

it('把服务端错误码显示成一句话，并保留球旁边的键盘出口', () => {
  useVoiceInputStore.setState({ phase: 'error', error: 'NO_SPEECH' })
  render(<VoiceComposer><input /></VoiceComposer>)
  // 没听清是中性提示，不该用错误色报警。
  const bubble = screen.getByRole('status')
  expect(bubble).toHaveTextContent("I didn't catch that")
  expect(bubble).toHaveAttribute('data-tone', 'neutral')
  expect(screen.queryByText('NO_SPEECH')).not.toBeInTheDocument()
  // 状态行让位给失败提示，球的位置不变。
  expect(screen.getByRole('button', { name: 'Switch to keyboard input' })).toBeInTheDocument()
})

it('识别到了但没发出去时保留原文并给重录动作，原始原因不上屏', () => {
  useVoiceInputStore.setState({
    mode: 'keyboard',
    phase: 'error',
    error: 'TypeError: Failed to fetch',
    failure: { kind: 'send', text: '帮我看看今天的日程' },
  })
  render(<VoiceComposer><input aria-label="草稿" /></VoiceComposer>)
  const alert = screen.getByRole('alert')
  expect(alert).toHaveTextContent('帮我看看今天的日程')
  expect(alert).not.toHaveTextContent('Failed to fetch')
  fireEvent.click(screen.getByRole('button', { name: 'Record again' }))
  expect(h.invoke).toHaveBeenCalledWith('voice_tool_start_manual_asr')
})

it('语音服务未连接时不显示底层 errno', () => {
  useVoiceStatusStore.setState({ status: null, offline: true })
  useVoiceInputStore.setState({ phase: 'error', error: 'Voice Tool 未连接: 没有那个文件或目录 (os error 2)' })
  render(<VoiceComposer><input /></VoiceComposer>)
  const alert = screen.getByRole('alert')
  expect(alert).toHaveTextContent('Voice service is not connected; voice input is unavailable.')
  expect(alert).not.toHaveTextContent('os error')
})

it('重新开始录音就收起上一次的失败提示', async () => {
  useVoiceInputStore.setState({ phase: 'error', error: 'NO_SPEECH' })
  render(<VoiceComposer><input /></VoiceComposer>)
  expect(screen.getByRole('status')).toHaveTextContent("I didn't catch that")
  await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Start voice input' })))
  expect(screen.queryByText(/I didn't catch that/)).not.toBeInTheDocument()
  expect(h.invoke).toHaveBeenCalledWith('voice_tool_start_manual_asr')
})

it('截图导入/发送失败回退的自动键盘态不写偏好', () => {
  // 界面此刻是键盘（截图临时态或发送失败回退），但用户偏好仍是语音。
  useVoiceInputStore.setState({ mode: 'keyboard', phase: 'error', error: 'NO_SPEECH' })
  render(<VoiceComposer><input aria-label="草稿" /></VoiceComposer>)
  expect(localStorage.getItem(MODE_STORAGE_KEY)).toBeNull()
  expect(useVoiceInputStore.getState().preferredMode).toBe('voice')
})

it('早先一次切换的失败不覆盖用户最后的键盘选择（语音请求也固定键盘）', async () => {
  let rejectFirst!: (cause: Error) => void
  h.invoke.mockImplementationOnce(
    () => new Promise<void>((_resolve, reject) => { rejectFirst = reject })
  )
  render(<VoiceComposer><input aria-label="草稿" /></VoiceComposer>)
  // 第一次：切键盘，原生取消还挂着。
  await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Switch to keyboard input' })))
  // 第二次：旧组件又请求语音，但产品策略固定键盘。
  await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Start voice input' })))
  // 早先那次取消这时才失败：不能把用户后来的选择改回错误态。
  await act(async () => rejectFirst(new Error('取消失败')))
  expect(useVoiceInputStore.getState()).toMatchObject({
    mode: 'keyboard',
    phase: 'idle',
    error: '',
    preferredMode: 'keyboard',
  })
  expect(localStorage.getItem(MODE_STORAGE_KEY)).toBeNull()
})
