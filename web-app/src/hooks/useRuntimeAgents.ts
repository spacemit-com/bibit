import { useEffect, useRef, useState } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { useRuntimeStore } from '@/stores/runtime-store'
import { formatRuntimeCommandError, type RuntimeAgent, type RuntimeId } from '@/lib/runtime-contract'
import {
  canSelectRuntimeAgent,
  clearSelectedRuntimeAgent,
  modelRequirement,
  modelRequirementHint,
  pickDefaultRuntimeAgent,
  readSelectedRuntimeAgent,
} from '@/lib/runtimeAgentSelection'
import i18n from '@/i18n/setup'

/** 首页新会话的会话标识；宿主动作显式指定的专家只在这次入口生效。 */
export const NEW_CONVERSATION_KEY = '__new__'

export type RuntimeAgentSelectionOptions = {
  /** 当前会话入口；变化即清空选择，普通新会话不继承上一次手选的专家。 */
  conversationKey?: string
  /** false 表示只读目录（会话头部/仅技能模式）：不读取也不消费宿主动作写入的指定。 */
  selectionEnabled?: boolean
}

type RuntimeAgentState = {
  epoch: string | undefined
  runtimeId: RuntimeId | undefined
  conversationKey: string
  targetId: string
  agents: RuntimeAgent[]
  selectedId: string
  defaultOnly: boolean
  error: string
  loading: boolean
}

type AgentSelectionScope = Pick<
  RuntimeAgentState,
  'epoch' | 'runtimeId' | 'conversationKey' | 'targetId' | 'selectedId' | 'defaultOnly'
>

/** 新会话的 Agent 选择属于目标；已有会话继续使用创建时绑定的 Agent。 */
export function useRuntimeAgents(
  enabled: boolean,
  options: RuntimeAgentSelectionOptions = {}
) {
  const conversationKey = options.conversationKey ?? NEW_CONVERSATION_KEY
  const selectionEnabled = options.selectionEnabled ?? true
  const epoch = useRuntimeStore(state => state.runtimeEpoch)
  const runtimeId = useRuntimeStore(state => state.runtimeId)
  const [attempt, refresh] = useState(0)
  const [state, setState] = useState<RuntimeAgentState>(() => ({
    epoch, runtimeId, conversationKey, targetId: '', agents: [], selectedId: '', defaultOnly: false, error: '', loading: true,
  }))
  // 同一会话刷新时保留用户当前选择；切换目标或会话入口都重新开始。
  const selectionRef = useRef<AgentSelectionScope>({ epoch, runtimeId, conversationKey, targetId: '', selectedId: '', defaultOnly: false })
  useEffect(() => {
    if (!enabled) return
    let active = true
    setState({ epoch, runtimeId, conversationKey, targetId: '', agents: [], selectedId: '', defaultOnly: false, error: '', loading: true })
    void (async () => {
      const before = await invoke<{ targetId: string; runtimeEpoch: string }>('runtime_target_identity')
      const agents = await invoke<RuntimeAgent[]>('runtime_agents_list')
      const after = await invoke<typeof before>('runtime_target_identity')
      if (before.targetId !== after.targetId || before.runtimeEpoch !== after.runtimeEpoch) throw new Error(i18n.t('chat:agentTargetSwitched'))
      if (!before.targetId) throw new Error(i18n.t('chat:agentTargetUnavailable'))
      const previous = selectionRef.current
      const sameScope = previous.epoch === epoch && previous.runtimeId === runtimeId && previous.conversationKey === conversationKey && previous.targetId === before.targetId
      const retained = sameScope ? previous.selectedId : ''
      if (!active) return
      // 插件宿主动作显式指定的下一次新会话入口：composer 成功读取后消费一次。
      // 只读目录（会话头部、仅技能模式）与已有会话都不消费。
      const staged = selectionEnabled && conversationKey === NEW_CONVERSATION_KEY
        ? readSelectedRuntimeAgent(before.targetId) : undefined
      if (staged) clearSelectedRuntimeAgent(before.targetId)
      const valid = (id: string) => (id && agents.some(agent => agent.id === id && canSelectRuntimeAgent(agent)) ? id : '')
      const selectedId = valid(staged ?? '') || valid(retained)
      const defaultOnly = !selectedId && sameScope && previous.defaultOnly
      selectionRef.current = { epoch, runtimeId, conversationKey, targetId: before.targetId, selectedId, defaultOnly }
      setState({ epoch, runtimeId, conversationKey, targetId: before.targetId, agents, selectedId, defaultOnly, error: '', loading: false })
    })().catch(cause => { if (active) setState({ epoch, runtimeId, conversationKey, targetId: '', agents: [], selectedId: '', defaultOnly: false, error: formatRuntimeCommandError(cause), loading: false }) })
    return () => { active = false }
  }, [enabled, epoch, runtimeId, conversationKey, selectionEnabled, attempt])
  const current = enabled && state.epoch === epoch && state.runtimeId === runtimeId && state.conversationKey === conversationKey
  const agents = current ? state.agents : []
  const selectable = agents.filter(canSelectRuntimeAgent)
  const picked = current ? selectable.find(agent => agent.id === state.selectedId) : undefined
  // 端侧助手为默认；它不可用时保持“请选择助手”的安全提示，不悄悄换其他专家。
  const defaultAgent = pickDefaultRuntimeAgent(agents)
  // 单专家仍可直接开始，但它不是端侧默认助手，按钮与菜单要保留其身份。
  // 显式取消专家后只恢复端侧默认；目录缺少默认时保留未选状态。
  const fallback = defaultAgent ?? (!state.defaultOnly && selectable.length === 1 ? selectable[0] : undefined)
  const selected = picked ?? (fallback && canSelectRuntimeAgent(fallback) ? fallback : undefined)
  const requirement = modelRequirement(selected?.unavailableReason)
  let reason = ''
  if (enabled) {
    if (!current || state.loading) reason = i18n.t('chat:agentsLoading')
    else if (state.error) reason = state.error
    else if (requirement) reason = i18n.t(modelRequirementHint(requirement))
    else if (selectable.length === 0) reason = i18n.t('common:noAssistantsAvailable')
    else if (!selected && selectable.every(agent => agent.unavailableReason === 'global_model_required')) {
      reason = i18n.t('chat:globalModelRequiredHint')
    } else if (!selected) reason = i18n.t('chat:selectAssistant')
  }
  return {
    agents, selected,
    targetId: current ? state.targetId : '',
    defaultAgent,
    // 默认呈现只属于端侧助手；没有生效选择时显示灰色选择入口。
    usingDefault: !selected || selected.id === defaultAgent?.id,
    experts: agents.filter(agent => agent.id !== defaultAgent?.id),
    reason,
    select(id: string) {
      if (!current || !state.agents.some(agent => agent.id === id && canSelectRuntimeAgent(agent))) return
      // 手选只留在本次 hook 内存，不写存储：下一次新会话不能继承这个专家。
      selectionRef.current = { epoch: state.epoch, runtimeId: state.runtimeId, conversationKey: state.conversationKey, targetId: state.targetId, selectedId: id, defaultOnly: false }
      setState(previous => ({ ...previous, selectedId: id, defaultOnly: false }))
    },
    useDefault() {
      if (!current) return
      selectionRef.current = { epoch: state.epoch, runtimeId: state.runtimeId, conversationKey: state.conversationKey, targetId: state.targetId, selectedId: '', defaultOnly: true }
      setState(previous => ({ ...previous, selectedId: '', defaultOnly: true }))
    },
    refresh: () => refresh(value => value + 1),
  }
}
