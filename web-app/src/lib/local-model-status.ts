export type SourceResult = {
  available: boolean
  data: unknown
  error?: string | null
}
export type LocalModelSnapshot = {
  checked_at: number
  gateway: Record<'asr' | 'llm' | 'embed' | 'errors', SourceResult>
  intent: SourceResult
  voice: SourceResult
  memory?: SourceResult
}
export type ModelState =
  | 'unknown' | 'missing' | 'downloading' | 'installed'
  | 'loading' | 'loaded' | 'error'
type MemoryLabel = 'memoryRecall' | 'memorySummary'
type ModelLabel = 'localIntent' | 'intentMatching' | 'languageModel' | 'textEmbedding' | MemoryLabel
type ModelNotice = 'noIntentBinding' | 'unknownIntentBinding' | 'unknownLanguageService' | 'unknownEmbeddingService' | 'unknownMemoryBinding'
export type LocalModel = {
  key: string
  id: string
  label: ModelLabel
  sharedLabel?: MemoryLabel
  owner: string
  state: ModelState
  active: boolean
  enabled: boolean
  detail?: string
  detailKey?: 'intentServiceUnconfirmed' | 'memoryUnconfigured' | 'memoryStateUnconfirmed'
  recentFault?: { message: string; occurred: number }
  progress?: number
}
export type LocalModelProjection = {
  models: LocalModel[]
  notices: ModelNotice[]
  problems: number
  pending: number
  unknown: number
}

type JsonObject = Record<string, unknown>
const object = (value: unknown): JsonObject =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as JsonObject : {}
const text = (value: unknown): string => typeof value === 'string' ? value : ''
const rows = (value: unknown): JsonObject[] =>
  Array.isArray(value) ? value.map(object) : []
const finite = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) ? value : undefined

function gatewayState(row: JsonObject): ModelState {
  if (row.loaded === true) return 'loaded'
  switch (row.status) {
    case 'available': case 'unregistered': return 'missing'
    case 'downloading': return 'downloading'
    case 'downloaded': case 'unloaded': return 'installed'
    case 'loading': return 'loading'
    case 'loaded': return 'loaded'
    case 'error': return 'error'
  }
  if (row.downloaded === true) return 'installed'
  if (row.download_status_available === false) return 'unknown'
  if (row.downloaded === false) return 'missing'
  return 'unknown'
}
function modelId(row: JsonObject): string {
  return text(row.id) || text(row.model_id) || text(row.name)
}
function sourceRows(source: SourceResult | undefined): JsonObject[] {
  return source?.available ? rows(source.data) : []
}
function downloadProgress(row: JsonObject): number | undefined {
  const value = finite(row.download_progress)
  return value === undefined ? undefined : Math.round(Math.max(0, Math.min(1, value)) * 100)
}
function errorText(row: JsonObject): string {
  const error = object(row.error)
  return text(row.error_message) || text(row.last_error) || text(row.download_error)
    || text(error.message) || text(row.error)
}
function faultTime(value: unknown): number {
  if (typeof value === 'number') return value < 10_000_000_000 ? value * 1000 : value
  if (typeof value !== 'string') return 0
  return Date.parse(value) || 0
}

// Gateway 的故障历史是补充证据。只附加到当前仍有问题的模型，已恢复的 loaded 优先。
function attachFault(model: LocalModel, faults: JsonObject[]): LocalModel {
  if (model.state === 'loaded' || model.state === 'loading' || model.state === 'downloading') return model
  const fault = faults.find((entry) =>
    text(entry.model) === model.id && text(entry.domain) === model.key.split(':')[0]
  )
  if (!fault) return model
  const message = text(fault.message)
  if (!message) return model
  const occurred = faultTime(fault.created_at ?? fault.timestamp ?? fault.ts ?? fault.time)
  // 没有逐次加载终态的接口，downloaded + 历史错误不能证明当前加载失败。
  return { ...model, recentFault: { message, occurred } }
}

export function projectLocalModels(
  snapshot: LocalModelSnapshot | null,
): LocalModelProjection {
  const models = new Map<string, LocalModel>()
  const notices: ModelNotice[] = []
  if (!snapshot) return { models: [], notices, problems: 0, pending: 0, unknown: 1 }
  const gateway = snapshot.gateway ?? {} as LocalModelSnapshot['gateway']
  const faultsData = object(gateway.errors?.data)
  const faults = rows(faultsData.errors ?? gateway.errors?.data).sort((a, b) =>
    faultTime(b.created_at ?? b.timestamp ?? b.ts) - faultTime(a.created_at ?? a.timestamp ?? a.ts)
  )
  const addGateway = (domain: 'llm' | 'embed', id: string, label: ModelLabel, active: boolean, enabled = true) => {
    const key = `${domain}:${id}`
    const previous = models.get(key)
    const source = gateway[domain]
    const row = sourceRows(source).find((item) => modelId(item) === id)
    const state: ModelState = row ? gatewayState(row) : source?.available ? 'missing' : 'unknown'
    const item: LocalModel = {
      key, id, label: previous?.active ? previous.label : label,
      owner: 'AI Gateway', state,
      active: active || previous?.active === true,
      enabled: enabled || previous?.enabled === true,
      detail: row ? errorText(row) || undefined : source?.error || undefined,
      progress: row ? downloadProgress(row) : undefined,
    }
    models.set(key, attachFault(item, faults))
  }

  if (snapshot.intent?.available) {
    const bindings = rows(object(snapshot.intent.data).models)
    if (!bindings.length) notices.push('noIntentBinding')
    for (const binding of bindings) {
      const domain = text(binding.model_type)
      const id = text(binding.name)
      if (!id || (domain !== 'llm' && domain !== 'embed')) continue
      addGateway(domain, id, domain === 'llm' ? 'localIntent' : 'intentMatching', true)
      const key = `${domain}:${id}`
      const item = models.get(key)!
      const download = object(binding.download)
      const server = object(binding.server)
      // Intent 提供活跃绑定及自身观察。不同健康证据冲突时保留待确认。
      if (server.status === 'running') {
        models.set(key, { ...item, state: 'loaded', detail: undefined, recentFault: undefined })
      } else if (server.status === 'starting') {
        models.set(key, { ...item, state: 'loading' })
      } else if (item.state === 'unknown' && download.status === 'completed') {
        models.set(key, { ...item, state: 'installed' })
      } else if (item.state === 'loaded' && server.status === 'stopped') {
        models.set(key, { ...item, state: 'unknown', detail: undefined, detailKey: 'intentServiceUnconfirmed' })
      }
    }
  } else notices.push('unknownIntentBinding')

  if (snapshot.memory?.available) {
    const data = object(snapshot.memory.data)
    for (const binding of rows(data.models)) {
      const domain = binding.domain
      const purpose = binding.purpose
      if (purpose !== 'recall' && purpose !== 'summary') continue
      const label = purpose === 'recall' ? 'memoryRecall' : 'memorySummary'
      if (binding.enabled !== true || (domain !== 'llm' && domain !== 'embed')) continue
      const id = text(binding.model_id)
      const provider = binding.provider
      if (id && provider === 'gateway' && data.gateway_matches_snapshot === true) {
        const key = `${domain}:${id}`
        const row = sourceRows(gateway[domain]).find((item) => modelId(item) === id)
        if (!row || (row.source_type !== 'remote' && row.source_type !== 'remote_api' && !row.api_base_url)) {
          const previous = models.get(key)
          // Shared status comes from the Gateway queried by the host, not
          // from an Intent observation that may use a different endpoint.
          addGateway(domain, id, label, true)
          if (previous) {
            const shared = models.get(key)!
            models.set(key, { ...shared, sharedLabel: label })
          }
          continue
        }
      }
      const key = `memory:${purpose}`
      models.set(key, {
        key, id, label, owner: 'Memory', active: true, enabled: true,
        state: 'unknown',
        detailKey: provider === 'unconfigured' ? 'memoryUnconfigured' : 'memoryStateUnconfirmed',
      })
    }
  } else if (snapshot.memory) notices.push('unknownMemoryBinding')

  // 语音唤醒、VAD 和 ASR 属于已隐藏的语音功能，本地模型列表只保留语言模型、
  // 文本向量和意图模型；宿主仍可能返回 voice/asr 数据，但这里不投影。
  for (const domain of ['llm', 'embed'] as const) {
    if (!gateway[domain]?.available) notices.push(domain === 'llm' ? 'unknownLanguageService' : 'unknownEmbeddingService')
    for (const row of sourceRows(gateway[domain])) {
      const id = modelId(row)
      const state = gatewayState(row)
      if (!id || models.has(`${domain}:${id}`) || ['missing', 'unknown'].includes(state)) continue
      if (row.source_type === 'remote' || row.source_type === 'remote_api' || row.api_base_url) continue
      addGateway(domain, id, domain === 'llm' ? 'languageModel' : 'textEmbedding', false)
    }
  }
  const result = [...models.values()]
  const required = result.filter((model) => model.active && model.enabled)
  return {
    models: result,
    notices,
    problems: required.filter((model) => model.state === 'missing' || model.state === 'error').length,
    pending: required.filter((model) => model.state === 'downloading' || model.state === 'loading').length,
    unknown: required.filter((model) => model.state === 'unknown').length,
  }
}
