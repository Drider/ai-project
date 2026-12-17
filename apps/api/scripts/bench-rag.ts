import { monitorEventLoopDelay, performance } from 'node:perf_hooks'
import { openDatabase } from '../src/db.ts'
import { createInventoryQueries } from '../src/inventory/queries.ts'
import { createStore } from '../src/store.ts'
import { createRagIndexStore } from '../src/rag/index-store.ts'
import { createInventorySearch } from '../src/rag/search.ts'

function percentile(values: number[], p: number): number {
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * p) - 1)] ?? 0
}

async function benchmark(size: number) {
  const db = openDatabase(':memory:')
  db.prepare('INSERT INTO places (name, location, hint) VALUES (?, ?, ?)').run('Benchmark inventory', 'lab', 'synthetic data')
  const insert = db.prepare('INSERT INTO items (place_id, name, details) VALUES (1, ?, ?)')
  const seed = db.transaction(() => {
    for (let id = 1; id <= size; id++) insert.run(`Synthetic component ${id}`, `reference part-${id} for latency benchmark`)
  })
  seed()

  const index = createRagIndexStore(db)
  const store = createStore(db, index.syncChanges)
  index.syncAll()
  const generation = index.startGeneration('benchmark-dummy-vectors')
  const vectorBlob = Buffer.from(new Float32Array([1, 0]).buffer)
  const documentIds = db.prepare('SELECT id FROM rag_documents').all() as { id: number }[]
  const vectorInsert = db.prepare(`INSERT INTO rag_embeddings (document_id, generation, model_id, dimensions, text_hash, vector)
    SELECT id, ?, 'benchmark-dummy-vectors', 2, text_hash, ? FROM rag_documents WHERE id=?`)
  const writeVectors = db.transaction(() => {
    for (const { id } of documentIds) vectorInsert.run(generation, vectorBlob, id)
    db.prepare("UPDATE rag_jobs SET status='complete'").run()
    db.prepare("UPDATE rag_generations SET dimensions=2, state='active' WHERE id=?").run(generation)
  })
  writeVectors()

  const search = createInventorySearch({
    db, index, queries: createInventoryQueries(db),
    embeddings: { embed: async () => { await new Promise((resolve) => setImmediate(resolve)); return [[1, 0]] } },
  })
  const delay = monitorEventLoopDelay({ resolution: 10 })
  delay.enable()
  const searchMs: number[] = []
  const legacyReadMs: number[] = []
  const concurrentLegacyReadMs: number[] = []
  const iterations = size === 1000 ? 50 : 30
  for (let run = 0; run < iterations; run++) {
    let started = performance.now()
    await search.search({ query: `Synthetic component ${size - run}`, limit: 10 }, new AbortController().signal)
    searchMs.push(performance.now() - started)

    for (let read = 0; read < 3; read++) {
      const readStarted = performance.now()
      await new Promise<void>((resolve) => setTimeout(resolve, 0))
      store.listPlaces()
      legacyReadMs.push(performance.now() - readStarted)
    }

    const readingDuringSearch = Array.from({ length: 3 }, () => new Promise<void>((resolve) => {
      const readStarted = performance.now()
      setTimeout(() => {
        store.listPlaces()
        concurrentLegacyReadMs.push(performance.now() - readStarted)
        resolve()
      }, 0)
    }))
    await Promise.all([
      search.search({ query: `Synthetic component ${size - run}`, limit: 10 }, new AbortController().signal),
      ...readingDuringSearch,
    ])
  }
  await new Promise((resolve) => setTimeout(resolve, 25))
  delay.disable()
  const result = {
    documents: size + 1,
    iterations,
    searchP50Ms: Number(percentile(searchMs, 0.5).toFixed(2)),
    searchP95Ms: Number(percentile(searchMs, 0.95).toFixed(2)),
    legacyStoreReadP95Ms: Number(percentile(legacyReadMs, 0.95).toFixed(2)),
    concurrentLegacyStoreReadP95Ms: Number(percentile(concurrentLegacyReadMs, 0.95).toFixed(2)),
    concurrentReadDeltaP95Ms: Number((percentile(concurrentLegacyReadMs, 0.95) - percentile(legacyReadMs, 0.95)).toFixed(2)),
    eventLoopLagP95Ms: Number((delay.percentile(95) / 1e6).toFixed(2)),
    rssMiB: Number((process.memoryUsage().rss / 1024 / 1024).toFixed(1)),
  }
  db.close()
  return result
}

console.log(JSON.stringify({ benchmarks: [await benchmark(1_000), await benchmark(10_000)] }, null, 2))
