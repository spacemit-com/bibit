import type { RuntimeAgent } from './runtime-contract'

/**
 * The expert a host action designates for the next new conversation, per target.
 *
 * This is not a user preference: only host actions write it, the composer takes
 * it once when it opens a new conversation, and manual picks stay in hook memory
 * so a later new conversation never inherits them.
 */
const pendingStorageKey = (targetId: string) => `bibit:agent:pending:${targetId}`

type ModelRequirement = 'agent_model_required' | 'global_model_required'

export function modelRequirement(reason: unknown): ModelRequirement | undefined {
  return reason === 'agent_model_required' || reason === 'global_model_required' ? reason : undefined
}

export function modelRequirementHint(reason: ModelRequirement) {
  return reason === 'global_model_required' ? 'chat:globalModelRequiredHint' : 'chat:agentModelRequiredHint'
}

/** A missing model can prevent replying while still allowing the assistant to be bound to a session. */
export const canSelectRuntimeAgent = (agent: RuntimeAgent) =>
  agent.available || modelRequirement(agent.unavailableReason) !== undefined

const edgeRuntimeAgentNames = ['BibitEdgeAssistant', 'BibitEdgeAssistant-Legacy']

/** User overrides keep the runtime name but may change the origin to `user`. */
export const isEdgeRuntimeAgent = (agent: RuntimeAgent) =>
  edgeRuntimeAgentNames.includes(agent.name)

/** Prefer the current edge assistant, then the preserved legacy edge assistant. */
export const pickDefaultRuntimeAgent = (
  agents: RuntimeAgent[]
): RuntimeAgent | undefined => {
  for (const name of edgeRuntimeAgentNames) {
    const edge = agents.find(agent => agent.origin === 'system' && agent.name === name)
      ?? agents.find(agent => agent.name === name)
    if (edge) return edge
  }
  return undefined
}

export const readSelectedRuntimeAgent = (targetId: string): string | undefined => {
  try {
    return localStorage.getItem(pendingStorageKey(targetId)) || undefined
  } catch {
    // 存储不可用时仍允许显式选择。
    return undefined
  }
}

/** Drop a designation once the composer has taken it, so it applies to one conversation only. */
export const clearSelectedRuntimeAgent = (targetId: string): void => {
  try {
    localStorage.removeItem(pendingStorageKey(targetId))
  } catch {
    // 已取走的选择仍可使用。
  }
}

export const writeSelectedRuntimeAgent = (
  targetId: string,
  agentId: string | null
): void => {
  try {
    if (agentId) localStorage.setItem(pendingStorageKey(targetId), agentId)
    else localStorage.removeItem(pendingStorageKey(targetId))
  } catch {
    // 当前选择仍可使用。
  }
}
