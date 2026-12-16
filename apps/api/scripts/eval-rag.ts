import { readFile } from 'node:fs/promises'
import { openDatabase } from '../src/db.ts'
import { readEnv } from '../src/env.ts'
import { createInventoryQueries } from '../src/inventory/queries.ts'
import { createInventoryService } from '../src/inventory/service.ts'
import { createEmbeddingClient } from '../src/llm/embeddings.ts'
import { createRagIndexStore } from '../src/rag/index-store.ts'
import { createIndexer } from '../src/rag/indexer.ts'
import { createInventorySearch } from '../src/rag/search.ts'

interface Fixture {
  places: Array<{ name: string; location: string; hint: string | null; items: Array<{ name: string; details: string | null }> }>
}
interface EvalQuery {
  query: string; entity: 'item' | 'place'; locationContains?: string
  expectedEntityIds: number[]; expectedBehavior: 'find' | 'abstain'
}

const env = readEnv()
if (!env.embeddingModel) throw new Error('Для eval-rag задайте LLM_EMBEDDING_MODEL.')
const [inventoryText, queryText] = await Promise.all([
  readFile(new URL('../src/rag/fixtures/inventory.json', import.meta.url), 'utf8'),
  readFile(new URL('../src/rag/fixtures/queries.json', import.meta.url), 'utf8'),
])
const fixture = JSON.parse(inventoryText) as Fixture
const evalQueries = JSON.parse(queryText) as EvalQuery[]
const db = openDatabase(':memory:')
const index = createRagIndexStore(db)
const inventory = createInventoryService(db, { onChanged: index.syncChanges })
const embeddings = createEmbeddingClient({ baseURL: env.embeddingBaseURL, apiKey: env.embeddingApiKey, modelId: env.embeddingModel })
const indexer = createIndexer({ index, embeddings, clock: { now: () => new Date().toISOString() } })

try {
  for (const place of fixture.places) {
    const created = inventory.apply({ type: 'create_place', input: { name: place.name, location: place.location, hint: place.hint } })
    const placeId = created.affectedEntities[0]!.id
    inventory.apply({ type: 'add_items', input: { placeId, items: place.items } })
  }
  index.startGeneration(env.embeddingModel)
  indexer.recover()
  while (await indexer.tick(new AbortController().signal)) { /* durable local index build */ }
  if (index.getStatus().mode !== 'ready') throw new Error('rag_index_incomplete')

  const cache = new Map<string, number[]>()
  const cachedEmbeddings = {
    async embed(texts: string[], signal: AbortSignal, modelId?: string) {
      const missing = [...new Set(texts.filter((text) => !cache.has(text)))]
      if (missing.length) {
        const vectors = await embeddings.embed(missing, signal, modelId)
        missing.forEach((text, position) => cache.set(text, vectors[position]!))
      }
      return texts.map((text) => cache.get(text)!)
    },
  }
  const thresholds = [0.1, 0.18, 0.25, 0.32, 0.4]
  const rows = []
  for (const threshold of thresholds) {
    const search = createInventorySearch({ db, index, embeddings: cachedEmbeddings, queries: createInventoryQueries(db), semanticThreshold: threshold })
    let positiveFound = 0
    let negativeWithHits = 0
    for (const testCase of evalQueries) {
      const result = await search.search({
        query: testCase.query, entity: testCase.entity, locationContains: testCase.locationContains, limit: 10,
      }, new AbortController().signal)
      const actual = new Set(result.hits.map(({ reference }) => reference.entityId))
      if (testCase.expectedBehavior === 'find' && testCase.expectedEntityIds.some((id) => actual.has(id))) positiveFound++
      if (testCase.expectedBehavior === 'abstain' && result.hits.length > 0) negativeWithHits++
    }
    const positives = evalQueries.filter(({ expectedBehavior }) => expectedBehavior === 'find').length
    const negatives = evalQueries.length - positives
    rows.push({ threshold, positives, positiveFound, recallAt10: Number((positiveFound / positives).toFixed(3)), negatives, negativeWithHits })
  }
  const recommended = [...rows].filter(({ negativeWithHits }) => negativeWithHits === 0)
    .sort((a, b) => b.recallAt10 - a.recallAt10 || b.threshold - a.threshold)[0] ?? null
  console.log(JSON.stringify({ modelId: env.embeddingModel, fixtureQueries: evalQueries.length, index: index.getStatus(), thresholds: rows, recommended }, null, 2))
  if (!recommended || recommended.recallAt10 < 0.9) process.exitCode = 1
} catch {
  console.error('RAG eval прерван; проверьте доступность embedding-провайдера и повторите запуск.')
  process.exitCode = 1
} finally {
  db.close()
}
