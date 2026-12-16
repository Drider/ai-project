import { join } from 'node:path'
import { mkdir } from 'node:fs/promises'
import { openDatabase } from '../src/db.ts'
import { readEnv } from '../src/env.ts'
import { createEmbeddingClient } from '../src/llm/embeddings.ts'
import { createRagIndexStore } from '../src/rag/index-store.ts'
import { createIndexer } from '../src/rag/indexer.ts'

const env = readEnv()
if (!env.embeddingModel) {
  console.error('Укажите LLM_EMBEDDING_MODEL для переиндексации.')
  process.exitCode = 2
} else {
  await mkdir(env.dataDir, { recursive: true })
  const db = openDatabase(join(env.dataDir, 'inventory.sqlite'))
  const index = createRagIndexStore(db)
  const clock = { now: () => new Date().toISOString() }
  const indexer = createIndexer({
    index,
    embeddings: createEmbeddingClient({ baseURL: env.embeddingBaseURL, apiKey: env.embeddingApiKey, modelId: env.embeddingModel }),
    clock,
  })
  try {
    index.syncAll()
    index.startGeneration(env.embeddingModel)
    indexer.recover()
    let completed = 0
    while (await indexer.tick(new AbortController().signal)) completed++
    const status = index.getStatus()
    console.log(JSON.stringify({ completedThisRun: completed, ...status }))
    if (status.mode !== 'ready') process.exitCode = 1
  } catch {
    console.error('Переиндексация прервана; задания сохранены для повторного запуска.')
    process.exitCode = 1
  } finally {
    db.close()
  }
}
