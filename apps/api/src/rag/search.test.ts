import { describe, expect, it, vi } from 'vitest'
import { createInventoryQueries } from '../inventory/queries.ts'
import { createInventoryService } from '../inventory/service.ts'
import { openDatabase } from '../db.ts'
import { createStore } from '../store.ts'
import { createRagIndexStore } from './index-store.ts'
import { createIndexer } from './indexer.ts'
import { createInventorySearch, normalizeSearchText, rankCandidates } from './search.ts'

describe('RAG search helpers', () => {
  it('normalizes Russian text while preserving significant article characters', () => {
    expect(normalizeSearchText('  MG90S M3x10 18T ёлка %_  ')).toBe('mg90s m3×10 18t елка %_')
  })

  it('combines lexical and semantic ranks once per document and prioritizes direct matches', () => {
    const ranked = rankCandidates(
      [{ documentId: 8, rank: 1, match: 'possible' }, { documentId: 3, rank: 2, match: 'direct' }],
      [{ documentId: 8, rank: 1, match: 'possible' }, { documentId: 4, rank: 2, match: 'possible' }],
      10,
    )
    expect(ranked.map(({ documentId }) => documentId)).toEqual([3, 8, 4])
  })
})

describe('inventory hybrid search', () => {
  it('prefers an exact model number and applies the same filters to lexical and semantic candidates', async () => {
    const db = openDatabase(':memory:')
    const index = createRagIndexStore(db)
    const store = createStore(db, index.syncChanges)
    const target = store.createPlace({ name: 'RC детали', location: 'верхний шкаф', hint: null })
    const other = store.createPlace({ name: 'RC запас', location: 'нижняя полка', hint: null })
    store.addItems(target.id, [{ name: 'Редуктор совместимый', details: null }, { name: 'MG90S servo', details: '9g' }])
    store.addItems(other.id, [{ name: 'MG90S корпус', details: null }])
    index.startGeneration('embed-v1')
    const vectorsByText = new Map<string, number[]>([
      ['Редуктор совместимый. RC детали. верхний шкаф', [0, 1]],
      ['MG90S servo. 9g. RC детали. верхний шкаф', [1, 0]],
      ['MG90S корпус. RC запас. нижняя полка', [1, 0]],
    ])
    const indexing = createIndexer({ index, embeddings: { embed: async (texts) => texts.map((text) => vectorsByText.get(text) ?? [0, 1]) }, clock: { now: () => '9999-12-31T00:00:00.000Z' } })
    while (await indexing.tick(new AbortController().signal)) { /* index fixture */ }
    const embed = vi.fn(async () => [[1, 0]])
    const search = createInventorySearch({ db, index, embeddings: { embed }, queries: createInventoryQueries(db) })
    const result = await search.search({ query: 'MG90S', placeId: target.id, locationContains: 'ВЕРХНИЙ', limit: 10 }, new AbortController().signal)
    expect(result.hits).toHaveLength(1)
    expect(result.hits[0]?.entity).toMatchObject({ name: 'MG90S servo' })
    expect(result.hits[0]?.reference.match).toBe('direct')
    expect(embed).toHaveBeenCalledWith(['MG90S'], expect.any(AbortSignal), 'embed-v1')
    db.close()
  })

  it('retrieves a Russian paraphrase through semantic vectors and deduplicates lexical overlap', async () => {
    const db = openDatabase(':memory:')
    const index = createRagIndexStore(db)
    const store = createStore(db, index.syncChanges)
    const place = store.createPlace({ name: 'Для модели', location: 'шкаф', hint: null })
    store.addItems(place.id, [{ name: 'Шестерня 18T', details: 'запасная передача' }])
    index.startGeneration('embed-v1')
    const indexing = createIndexer({ index, embeddings: { embed: async () => [[0, 1]] }, clock: { now: () => '9999-12-31T00:00:00.000Z' } })
    while (await indexing.tick(new AbortController().signal)) { /* index fixture */ }
    const search = createInventorySearch({ db, index, embeddings: { embed: async () => [[0, 1]] }, queries: createInventoryQueries(db) })
    const result = await search.search({ query: 'запасная передача', limit: 10 }, new AbortController().signal)
    expect(result.hits[0]?.entity.name).toBe('Шестерня 18T')
    expect(result.hits.filter(({ entity }) => entity.name === 'Шестерня 18T')).toHaveLength(1)
    expect(result.coverage).toBe('full')
    db.close()
  })

  it('returns partial coverage while the active index is still building', async () => {
    const db = openDatabase(':memory:')
    const index = createRagIndexStore(db)
    const store = createStore(db, index.syncChanges)
    const place = store.createPlace({ name: 'Промежуточный индекс', location: 'шкаф', hint: null })
    store.addItems(place.id, [{ name: 'Шестерня', details: null }])
    index.startGeneration('embed-v1')
    const search = createInventorySearch({ db, index, embeddings: { embed: async () => [[1, 0]] }, queries: createInventoryQueries(db) })
    const result = await search.search({ query: 'шестерня' }, new AbortController().signal)
    expect(result.hits).toHaveLength(1)
    expect(result.coverage).toBe('partial')
    expect(result.warnings).not.toHaveLength(0)
    db.close()
  })

  it('does not continue searching after the caller has aborted', async () => {
    const db = openDatabase(':memory:')
    const index = createRagIndexStore(db)
    const search = createInventorySearch({
      db, index, queries: createInventoryQueries(db), embeddings: { embed: async () => [[1, 0]] },
    })
    const controller = new AbortController()
    controller.abort()
    await expect(search.search({ query: 'anything' }, controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
    db.close()
  })

  it('falls back to lexical-only on embedding timeout and safely handles FTS and LIKE metacharacters', async () => {
    const db = openDatabase(':memory:')
    const index = createRagIndexStore(db)
    const store = createStore(db, index.syncChanges)
    const place = store.createPlace({ name: 'Крепёж %_ " OR *', location: 'кладовая', hint: null })
    store.addItems(place.id, [
      { name: 'Винт M3×10', details: '18T ёлка' },
      { name: 'Сервопривод MG90S', details: 'миниатюрный привод' },
    ])
    index.startGeneration('embed-v1')
    const indexing = createIndexer({ index, embeddings: { embed: async () => [[1, 0]] }, clock: { now: () => '9999-12-31T00:00:00.000Z' } })
    while (await indexing.tick(new AbortController().signal)) { /* index fixture */ }
    const search = createInventorySearch({
      db, index, queries: createInventoryQueries(db), timeoutMs: 5,
      embeddings: { embed: async () => new Promise<number[][]>(() => {}) },
    })
    const punctuation = await search.search({ query: '" OR *' }, new AbortController().signal)
    expect(punctuation.hits).toHaveLength(3)
    const percent = await search.search({ query: '%' }, new AbortController().signal)
    expect(percent.coverage).toBe('lexical_only')
    expect(percent.warnings).toContain('semantic_search_unavailable')
    const article = await search.search({ query: 'M3x10' }, new AbortController().signal)
    expect(article.hits[0]?.entity).toMatchObject({ name: 'Винт M3×10' })
    const underscore = await search.search({ query: '_' }, new AbortController().signal)
    expect(underscore.hits).toHaveLength(3)
    const likeFallback = createInventorySearch({
      db,
      index: { ...index, isFtsAvailable: () => false },
      queries: createInventoryQueries(db),
      embeddings: { embed: async () => { throw new Error('not_needed') } },
    })
    const fallbackArticle = await likeFallback.search({ query: 'M3×10' }, new AbortController().signal)
    expect(fallbackArticle.hits[0]?.entity).toMatchObject({ name: 'Винт M3×10' })
    const wrongModel = await search.search({ query: 'серво MG996R', entity: 'item' }, new AbortController().signal)
    expect(wrongModel.hits).toHaveLength(0)
    expect(normalizeSearchText('Ёлка')).toBe('елка')
    expect(normalizeSearchText('   ')).toBe('')
    expect(db.prepare('SELECT COUNT(*) AS count FROM rag_documents WHERE entity_type=\'item\'').get()).toEqual({ count: 2 })
    db.close()
  })

  it('caps top-k at twenty and marks results as truncated when more records match', async () => {
    const db = openDatabase(':memory:')
    const index = createRagIndexStore(db)
    const store = createStore(db, index.syncChanges)
    const first = store.createPlace({ name: 'Полка первая', location: 'кладовая', hint: null })
    const second = store.createPlace({ name: 'Полка вторая', location: 'гараж', hint: null })
    store.addItems(first.id, Array.from({ length: 25 }, (_, i) => ({ name: `Редкая деталь ${i + 1}`, details: null })))
    index.startGeneration('embed-v1')
    const indexing = createIndexer({ index, embeddings: { embed: async () => [[1, 0]] }, clock: { now: () => '9999-12-31T00:00:00.000Z' } })
    while (await indexing.tick(new AbortController().signal)) { /* index fixture */ }
    const search = createInventorySearch({
      db, index, queries: createInventoryQueries(db),
      embeddings: { embed: async () => [[1, 0]] },
    })
    const result = await search.search({ query: 'деталь', placeId: first.id, limit: 30 as 20 }, new AbortController().signal)
    expect(result.hits).toHaveLength(20)
    expect(result.truncated).toBe(true)
    expect(result.hits.every(({ reference }) => reference.placeId === first.id)).toBe(true)
    expect(db.prepare("SELECT COUNT(*) AS count FROM rag_documents WHERE entity_type='item' AND normalized_text LIKE '%деталь%'").get()).toEqual({ count: 25 })
    db.close()
  })

  it('discards a stale candidate moved out of a requested box during embedding', async () => {
    const db = openDatabase(':memory:')
    const index = createRagIndexStore(db)
    const store = createStore(db, index.syncChanges)
    const first = store.createPlace({ name: 'Полка первая', location: 'кладовая', hint: null })
    const second = store.createPlace({ name: 'Полка вторая', location: 'гараж', hint: null })
    store.addItems(first.id, [{ name: 'Редкая деталь', details: null }])
    index.startGeneration('embed-v1')
    const indexing = createIndexer({ index, embeddings: { embed: async () => [[1, 0]] }, clock: { now: () => '9999-12-31T00:00:00.000Z' } })
    while (await indexing.tick(new AbortController().signal)) { /* index fixture */ }
    const search = createInventorySearch({
      db, index, queries: createInventoryQueries(db),
      embeddings: { embed: async () => { store.updateItem(1, { placeId: second.id }); return [[1, 0]] } },
    })
    const result = await search.search({ query: 'деталь', placeId: first.id }, new AbortController().signal)
    expect(result.hits.some(({ entity }) => entity.name === 'Редкая деталь')).toBe(false)
    db.close()
  })
})
