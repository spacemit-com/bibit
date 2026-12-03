import { useState } from 'react'

// Retain display data during exit animations; use live data for open/actions.
export function useDialogContent<T>(content: T | null | undefined) {
  const [lastContent, setLastContent] = useState(content)
  if (content != null && content !== lastContent) {
    setLastContent(content)
  }
  return content ?? lastContent
}
