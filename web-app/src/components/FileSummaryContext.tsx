import { createContext, useContext } from 'react'
import type { ConversationCardScope } from '@/stores/conversation-card-state'
import type { FileReference } from '@/lib/file-results'

export type FileSummarySender = (scope: ConversationCardScope, reference: FileReference) => Promise<unknown>
export const FileSummaryContext = createContext<{ send?: FileSummarySender; busy?: boolean }>({})
export const useFileSummary = () => useContext(FileSummaryContext)
