import type { RuntimeAgent } from './runtime-contract'

/** 名称由 Runtime 提供；协议 id 不作为用户可见的助手名称。 */
export const runtimeAgentDisplayName = (
  agent: RuntimeAgent | undefined,
  language: string,
  fallback: string
) => {
  const names = language.toLowerCase().startsWith('zh')
    ? [agent?.zhName, agent?.enName, agent?.name]
    : [agent?.enName, agent?.zhName, agent?.name]
  return names.find(name => name?.trim())?.trim() || fallback
}
