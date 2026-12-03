import { Bot } from 'lucide-react'
import { useTranslation } from '@/i18n/react-i18next-compat'
import { useRuntimeAgents } from '@/hooks/useRuntimeAgents'
import { runtimeAgentDisplayName } from '@/lib/runtimeAgentPresentation'
import { isEdgeRuntimeAgent } from '@/lib/runtimeAgentSelection'

/** 会话使用创建时绑定的助手；默认助手省略标签，其他助手显示 Runtime 名称。 */
export function SessionExpertChip({ agentId, enabled }: { agentId: string; enabled: boolean }) {
  const { t, i18n } = useTranslation()
  const { agents, defaultAgent } = useRuntimeAgents(enabled && agentId.length > 0, { selectionEnabled: false })
  if (!enabled || !agentId || agents.length === 0) return null
  const agent = agents.find(item => item.id === agentId)
  if (agent && isEdgeRuntimeAgent(agent) && agentId === defaultAgent?.id) return null
  const name = runtimeAgentDisplayName(agent, i18n.language, t('chat:copyRoleAssistant'))
  return (
    <span
      data-testid="session-expert-chip"
      title={t('chat:sessionExpertTooltip', { name })}
      className="flex min-w-0 items-center gap-1.5 rounded-full border border-border/60 bg-muted px-2.5 py-1 text-xs font-medium text-foreground/70"
    >
      <Bot size={13} aria-hidden className="shrink-0" />
      <span className="truncate" aria-label={t('chat:sessionExpertAria', { name })}>{name}</span>
    </span>
  )
}
