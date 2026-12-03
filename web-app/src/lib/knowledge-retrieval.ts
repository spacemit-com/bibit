export type KnowledgeChunk = {
  id: string
  content: string
  documentId: string
  documentName: string
  similarity: number
  termSimilarity?: number
  vectorSimilarity?: number
  url?: string
}
export type KnowledgeContext = {
  type: 'knowledge_retrieval'
  status: 'succeeded' | 'empty' | 'failed'
  question: string
  chunks: KnowledgeChunk[]
  total: number
  elapsedMs?: number
  error?: string
}
