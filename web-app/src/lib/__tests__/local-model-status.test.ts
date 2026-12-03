import { describe, expect, it } from 'vitest'
import { projectLocalModels, type LocalModelSnapshot, type SourceResult } from '../local-model-status'

const source = (data: unknown): SourceResult => ({ available: true, data, error: null })
const unavailable = (): SourceResult => ({ available: false, data: null, error: '服务不可达' })
function fixture(): LocalModelSnapshot {
  return {
    checked_at: Date.now(),
    gateway: {
      asr: source([{ id: 'sensevoice', downloaded: true, loaded: false }]),
      llm: source([{ id: 'active-llm', status: 'downloaded' }, { id: 'unused-model', status: 'available' }]),
      embed: source([{ id: 'embed-q4', status: 'loaded' }, { id: 'embed-q8', status: 'available' }]),
      errors: source({ errors: [] }),
    },
    intent: source({ models: [
      { model_type: 'llm', name: 'active-llm', download: { status: 'completed' }, server: { status: 'stopped' } },
      { model_type: 'embed', name: 'embed-q4', download: { status: 'completed' }, server: { status: 'running' } },
    ] }),
    voice: source({ audio_online: true, preparation: { state: 'installed' }, models: [
      { id: 'xiaojin-kws', state: 'loaded', loaded: true },
      { id: 'silero-vad', state: 'loaded', loaded: true },
    ] }),
  }
}

describe('本地模型状态归并', () => {
  it('共享 Gateway 模型只展示一次并保留两个用途', () => {
    const snapshot = fixture()
    snapshot.memory = source({ gateway_matches_snapshot: true, models: [
      { purpose: 'recall', domain: 'embed', model_id: 'embed-q4', provider: 'gateway', enabled: true },
      { purpose: 'summary', domain: 'llm', model_id: 'active-llm', provider: 'gateway', enabled: false },
    ] })
    const result = projectLocalModels(snapshot)
    expect(result.models.filter((row) => row.id === 'embed-q4')).toEqual([
      expect.objectContaining({ label: 'intentMatching', sharedLabel: 'memoryRecall', state: 'loaded' }),
    ])
    expect(result.models.find((row) => row.id === 'active-llm')?.label).toBe('localIntent')
  })
  it('共享模型状态以当前 Gateway 为准，不借用 Intent 的运行报告', () => {
    const snapshot = fixture()
    snapshot.gateway.embed = source([{ id: 'embed-q4', status: 'downloaded' }])
    snapshot.memory = source({ gateway_matches_snapshot: true, models: [
      { purpose: 'recall', domain: 'embed', model_id: 'embed-q4', provider: 'gateway', enabled: true },
    ] })
    expect(projectLocalModels(snapshot).models.find((row) => row.id === 'embed-q4')).toMatchObject({
      label: 'intentMatching', sharedLabel: 'memoryRecall', state: 'installed',
    })
  })
  it('明确绑定的 Gateway 模型未安装时计为问题', () => {
    const snapshot = fixture()
    snapshot.memory = source({ gateway_matches_snapshot: true, models: [
      { purpose: 'recall', domain: 'embed', model_id: 'embed-q8', provider: 'gateway', enabled: true },
    ] })
    const result = projectLocalModels(snapshot)
    expect(result.models.find((row) => row.id === 'embed-q8')?.state).toBe('missing')
    expect(result.problems).toBe(1)
  })
  it.each([
    { provider: 'external', matched: true, gatewayRemote: false },
    { provider: 'gateway', matched: false, gatewayRemote: false },
    { provider: 'gateway', matched: true, gatewayRemote: true },
  ])('不同服务或远端模型不借用同名条目的加载状态：%j', ({ provider, matched, gatewayRemote }) => {
    const snapshot = fixture()
    if (gatewayRemote) snapshot.gateway.embed = source([
      { id: 'embed-q4', status: 'loaded', source_type: 'remote_api' },
    ])
    snapshot.memory = source({ gateway_matches_snapshot: matched, models: [
      { purpose: 'recall', domain: 'embed', model_id: 'embed-q4', provider, enabled: true },
    ] })
    const result = projectLocalModels(snapshot)
    expect(result.models.find((row) => row.key === 'memory:recall')).toMatchObject({
      state: 'unknown', id: 'embed-q4', label: 'memoryRecall', detailKey: 'memoryStateUnconfirmed',
    })
    expect(result.models.find((row) => row.key === 'embed:embed-q4')?.label).toBe('intentMatching')
    expect(result.problems).toBe(0)
  })
  it('Memory 旧接口或离线不影响其它模型', () => {
    const snapshot = fixture()
    const baseline = projectLocalModels(snapshot)
    snapshot.memory = unavailable()
    const result = projectLocalModels(snapshot)
    expect(result.models).toEqual(baseline.models)
    expect(result.notices).toContain('unknownMemoryBinding')
  })
  it('只汇总活跃绑定，不把预设目录或另一个量化版本当作缺失', () => {
    const result = projectLocalModels(fixture())
    expect(result.models.map((row) => row.id)).not.toContain('unused-model')
    expect(result.models.map((row) => row.id)).not.toContain('embed-q8')
    expect(result.models.find((row) => row.id === 'active-llm')?.state).toBe('installed')
    expect(result.problems).toBe(0)
    expect(result.pending).toBe(0)
  })
  it('只在模型源响应正常时确认活跃模型缺失', () => {
    const snapshot = fixture()
    snapshot.gateway.llm = source([])
    expect(projectLocalModels(snapshot).problems).toBe(1)
    snapshot.gateway.llm = unavailable()
    const result = projectLocalModels(snapshot)
    expect(result.problems).toBe(0)
    expect(result.models.find((row) => row.id === 'active-llm')?.state).toBe('installed')
    expect(result.notices).toContain('unknownLanguageService')
  })
  it('仅展示服务端给出的真实下载百分比', () => {
    const snapshot = fixture()
    snapshot.gateway.llm = source([{ id: 'active-llm', status: 'downloading', download_progress: 0.375 }])
    const result = projectLocalModels(snapshot)
    expect(result.pending).toBe(1)
    expect(result.models.find((row) => row.id === 'active-llm')?.progress).toBe(38)
    snapshot.gateway.llm = source([{ id: 'active-llm', status: 'loading' }])
    expect(projectLocalModels(snapshot).models.find((row) => row.id === 'active-llm')?.progress).toBeUndefined()
  })
  it('下载失败保留错误原因，恢复 loaded 后历史错误不覆盖成功', () => {
    const snapshot = fixture()
    snapshot.gateway.llm = source([{ id: 'active-llm', status: 'error', error_message: '磁盘空间不足' }])
    expect(projectLocalModels(snapshot).problems).toBe(1)
    expect(projectLocalModels(snapshot).models.find((row) => row.id === 'active-llm')?.detail).toContain('磁盘空间不足')
    snapshot.gateway.errors = source({ errors: [{ domain: 'llm', model: 'active-llm', message: '旧的加载失败', timestamp: new Date().toISOString() }] })
    snapshot.gateway.llm = source([{ id: 'active-llm', status: 'loaded' }])
    snapshot.intent = source({ models: [{ model_type: 'llm', name: 'active-llm', server: { status: 'running' } }] })
    const row = projectLocalModels(snapshot).models.find((item) => item.id === 'active-llm')
    expect(row?.state).toBe('loaded')
    expect(row?.detail).toBeUndefined()
  })
  it('历史加载故障作为补充，不把 downloaded 无条件认定为当前失败', () => {
    const snapshot = fixture()
    snapshot.gateway.errors = source({ errors: [{ domain: 'llm', model: 'active-llm', message: 'warmup 失败' }] })
    const row = projectLocalModels(snapshot).models.find((item) => item.id === 'active-llm')
    expect(row?.state).toBe('installed')
    expect(row?.recentFault).toEqual({ message: 'warmup 失败', occurred: 0 })
  })
  it('不汇总语音唤醒、VAD、ASR 行或语音状态文案', () => {
    const snapshot = fixture()
    snapshot.voice = source({
      audio_online: false,
      preparation: { state: 'error', message: '模型损坏' },
      models: [
        { id: 'xiaojin-kws', state: 'missing' },
        { id: 'silero-vad', state: 'preparing' },
      ],
    })
    snapshot.gateway.asr = source([{ id: 'sensevoice', downloaded: true, loaded: true }])
    const result = projectLocalModels(snapshot)
    expect(result.models.map((row) => row.id)).not.toContain('xiaojin-kws')
    expect(result.models.map((row) => row.id)).not.toContain('silero-vad')
    expect(result.models.map((row) => row.id)).not.toContain('sensevoice')
    expect(result.models.some((row) => row.owner === 'BiBit Voice')).toBe(false)
    expect(result.notices.join('\n')).not.toMatch(/语音|Voice/)
    expect(result.problems).toBe(0)
  })
  it('Gateway 返回的 ASR 模型即使已加载也不进入列表', () => {
    const snapshot = fixture()
    snapshot.gateway.asr = source([
      { id: 'qwen3_asr', status: 'loaded', loaded: true },
      { id: 'sensevoice', status: 'downloading', download_progress: 0.5 },
    ])
    const result = projectLocalModels(snapshot)
    expect(result.models.map((row) => row.id)).not.toContain('qwen3_asr')
    expect(result.models.map((row) => row.id)).not.toContain('sensevoice')
    expect(result.problems).toBe(0)
    expect(result.pending).toBe(0)
  })
  it('ASR 源不可用不再产生语音待确认提示', () => {
    const snapshot = fixture()
    snapshot.gateway.asr = unavailable()
    const result = projectLocalModels(snapshot)
    expect(result.notices.some((notice) => notice.includes('语音'))).toBe(false)
    expect(result.models.map((row) => row.id)).not.toContain('sensevoice')
  })
  it('部分域不可用不影响其他域，也不重新引入语音行', () => {
    const snapshot = fixture()
    snapshot.gateway.embed = unavailable()
    snapshot.intent = unavailable()
    const result = projectLocalModels(snapshot)
    expect(result.models.map((row) => row.id)).not.toContain('xiaojin-kws')
    expect(result.notices).toContain('unknownIntentBinding')
    expect(result.notices).toContain('unknownEmbeddingService')
    expect(result.notices.some((notice) => notice.includes('语音'))).toBe(false)
  })
})
