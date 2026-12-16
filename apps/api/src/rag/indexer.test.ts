import { describe, expect, it } from 'vitest'
import { openDatabase } from '../db.ts'
import { createInventoryService } from '../inventory/service.ts'
import { createStore } from '../store.ts'
import { createRagIndexStore } from './index-store.ts'
import { createIndexer } from './indexer.ts'

describe('RAG index store', () => {
  it('updates documents and schedules embeddings when inventory changes', () => {
    const db = openDatabase(':memory:')
    const index = createRagIndexStore(db)
    const inventory = createInventoryService(db, { onChanged: index.syncChanges })
    inventory.apply({ type: 'create_place', input: { name: 'Коробка RC', location: 'шкаф', hint: null } })
    inventory.apply({ type: 'add_items', input: { placeId: 1, items: [{ name: 'Шестерня', details: null }] } })
    expect(db.prepare('SELECT entity_type, entity_id FROM rag_documents ORDER BY entity_type').all()).toEqual([
      { entity_type: 'item', entity_id: 1 }, { entity_type: 'place', entity_id: 1 },
    ])
    expect(index.startGeneration('test-embed')).toBeTruthy()
    expect(index.claimJob('9999-12-31T00:00:00.000Z')).not.toBeNull()
    db.close()
  })

  it('rejects an embedding result after the document text has changed', () => {
    const db = openDatabase(':memory:')
    const index = createRagIndexStore(db)
    const inventory = createInventoryService(db, { onChanged: index.syncChanges })
    inventory.apply({ type: 'create_place', input: { name: 'Коробка RC', location: 'шкаф', hint: null } })
    inventory.apply({ type: 'add_items', input: { placeId: 1, items: [{ name: 'Шестерня', details: null }] } })
    index.startGeneration('test-embed')
    let oldJob = index.claimJob('9999-12-31T00:00:00.000Z')!
    if (!oldJob.text.includes('Шестерня')) oldJob = index.claimJob('9999-12-31T00:00:00.000Z')!
    inventory.apply({ type: 'update_item', input: { itemId: 1, patch: { name: 'Мотор' } } })
    expect(index.completeJob(oldJob, [1, 0])).toBe(false)
    db.close()
  })
})

describe('RAG indexer', () => {
  it('embeds a claimed document and stores the vector for its generation', async () => {
    const db = openDatabase(':memory:')
    const index = createRagIndexStore(db)
    const inventory = createInventoryService(db, { onChanged: index.syncChanges })
    inventory.apply({ type: 'create_place', input: { name: 'Коробка RC', location: 'шкаф', hint: null } })
    index.startGeneration('test-embed')
    const calls: unknown[] = []
    const indexer = createIndexer({
      index,
      embeddings: { embed: async (texts, _signal, modelId) => { calls.push({ texts, modelId }); return [[1, 0]] } },
      clock: { now: () => '9999-12-31T00:00:00.000Z' },
    })
    await expect(indexer.tick(new AbortController().signal)).resolves.toBe(true)
    expect(calls).toEqual([{ texts: ['Коробка RC. шкаф'], modelId: 'test-embed' }])
    expect(index.getStatus()).toMatchObject({ total: 1, ready: 1, mode: 'ready' })
    db.close()
  })

  it('recovers running jobs after a process restart', () => {
    const db = openDatabase(':memory:')
    const index = createRagIndexStore(db)
    const inventory = createInventoryService(db, { onChanged: index.syncChanges })
    inventory.apply({ type: 'create_place', input: { name: 'Коробка RC', location: 'шкаф', hint: null } })
    index.startGeneration('test-embed')
    index.claimJob('9999-12-31T00:00:00.000Z')
    expect(index.recoverJobs()).toBe(1)
    expect(index.claimJob('9999-12-31T00:00:00.000Z')).not.toBeNull()
    db.close()
  })

  it('rolls back both inventory writes and index jobs when index synchronization fails', () => {
    const db = openDatabase(':memory:')
    const index = createRagIndexStore(db)
    const store = createStore(db, (changes) => {
      index.syncChanges(changes)
      throw new Error('index_write_failed')
    })
    expect(() => store.createPlace({ name: 'Коробка RC', location: 'шкаф', hint: null })).toThrow('index_write_failed')
    expect(db.prepare('SELECT COUNT(*) AS count FROM places').get()).toEqual({ count: 0 })
    expect(db.prepare('SELECT COUNT(*) AS count FROM rag_documents').get()).toEqual({ count: 0 })
    expect(db.prepare('SELECT COUNT(*) AS count FROM rag_jobs').get()).toEqual({ count: 0 })
    db.close()
  })

  it('aborts an embedding request that exceeds the indexing deadline', async () => {
    const db = openDatabase(':memory:')
    const index = createRagIndexStore(db)
    const inventory = createInventoryService(db, { onChanged: index.syncChanges })
    inventory.apply({ type: 'create_place', input: { name: 'Коробка RC', location: 'шкаф', hint: null } })
    index.startGeneration('test-embed')
    let requestSignal: AbortSignal | undefined
    const indexer = createIndexer({
      index,
      embeddings: { embed: async (_texts, signal) => {
        requestSignal = signal
        return new Promise<number[][]>(() => {})
      } },
      clock: { now: () => '9999-12-31T00:00:00.000Z' },
      timeoutMs: 10,
    })
    await expect(indexer.tick(new AbortController().signal)).resolves.toBe(true)
    expect(requestSignal?.aborted).toBe(true)
    expect(index.getStatus()).toMatchObject({ failed: 0, mode: 'building' })
    expect(db.prepare("SELECT status, last_error_code FROM rag_jobs").get()).toMatchObject({ status: 'queued', last_error_code: 'timeout' })
    db.close()
  })

  it('backfills documents that were created before the RAG indexer existed', () => {
    const db = openDatabase(':memory:')
    const inventory = createInventoryService(db)
    inventory.apply({ type: 'create_place', input: { name: 'Старая коробка', location: 'антресоль', hint: null } })
    const index = createRagIndexStore(db)
    index.syncAll()
    expect(db.prepare('SELECT document_text FROM rag_documents').all()).toEqual([{ document_text: 'Старая коробка. антресоль' }])
    db.close()
  })

  it('wires the production Store to an index by default and backfills existing inventory', () => {
    const db = openDatabase(':memory:')
    createInventoryService(db).apply({ type: 'create_place', input: { name: 'Старая коробка', location: 'антресоль', hint: null } })
    const store = createStore(db)
    const place = store.createPlace({ name: 'Новая коробка', location: 'шкаф', hint: null })
    expect(db.prepare('SELECT document_text FROM rag_documents WHERE entity_type=\'place\' ORDER BY entity_id').all())
      .toEqual([{ document_text: 'Старая коробка. антресоль' }, { document_text: 'Новая коробка. шкаф' }])
    db.close()
  })

  it('updates item documents after a manual Store edit and removes them after delete', () => {
    const db = openDatabase(':memory:')
    const index = createRagIndexStore(db)
    const store = createStore(db, index.syncChanges)
    const place = store.createPlace({ name: 'Коробка RC', location: 'шкаф', hint: null })
    const [item] = store.addItems(place.id, [{ name: 'Шестерня', details: null }])!
    expect(db.prepare("SELECT document_text FROM rag_documents WHERE entity_type='item' AND entity_id=?").get(item!.id))
      .toEqual({ document_text: 'Шестерня. Коробка RC. шкаф' })
    store.updateItem(item!.id, { name: 'Мотор' })
    expect(db.prepare("SELECT document_text FROM rag_documents WHERE entity_type='item' AND entity_id=?").get(item!.id))
      .toEqual({ document_text: 'Мотор. Коробка RC. шкаф' })
    store.deleteItem(item!.id)
    expect(db.prepare("SELECT document_text FROM rag_documents WHERE entity_type='item' AND entity_id=?").get(item!.id)).toBeUndefined()
    db.close()
  })

  it('refreshes item documents when their box is renamed or the item moves', () => {
    const db = openDatabase(':memory:')
    const index = createRagIndexStore(db)
    const store = createStore(db, index.syncChanges)
    const first = store.createPlace({ name: 'Коробка A', location: 'шкаф', hint: null })
    const second = store.createPlace({ name: 'Коробка B', location: 'полка', hint: null })
    const [item] = store.addItems(first.id, [{ name: 'Шестерня', details: null }])!

    store.updatePlace(first.id, { name: 'Коробка RC' })
    expect(db.prepare('SELECT document_text FROM rag_documents WHERE entity_type=\'item\' AND entity_id=?').get(item!.id))
      .toEqual({ document_text: 'Шестерня. Коробка RC. шкаф' })

    store.updateItem(item!.id, { placeId: second.id })
    expect(db.prepare('SELECT place_id, document_text FROM rag_documents WHERE entity_type=\'item\' AND entity_id=?').get(item!.id))
      .toEqual({ place_id: second.id, document_text: 'Шестерня. Коробка B. полка' })
    db.close()
  })

  it('retries failed embeddings with the configured backoff and stops after five attempts', async () => {
    const db = openDatabase(':memory:')
    const index = createRagIndexStore(db)
    const inventory = createInventoryService(db, { onChanged: index.syncChanges })
    inventory.apply({ type: 'create_place', input: { name: 'Коробка RC', location: 'шкаф', hint: null } })
    index.startGeneration('test-embed')
    let nowMs = Date.parse('2030-01-01T00:00:00.000Z')
    const indexer = createIndexer({
      index,
      embeddings: { embed: async () => { throw new Error('provider_unavailable') } },
      clock: { now: () => new Date(nowMs).toISOString() },
    })

    for (const delay of [1, 5, 30, 120]) {
      await indexer.tick(new AbortController().signal)
      const job = db.prepare('SELECT status, available_at FROM rag_jobs').get() as { status: string; available_at: string }
      expect(job.status).toBe('queued')
      nowMs = Date.parse(job.available_at)
    }
    await indexer.tick(new AbortController().signal)
    expect(db.prepare('SELECT status, attempts FROM rag_jobs').get()).toEqual({ status: 'failed', attempts: 5 })
    expect(index.getStatus()).toMatchObject({ failed: 1, mode: 'building' })
    db.close()
  })

  it('supersedes a failed job when its document changes so the generation can finish', async () => {
    const db = openDatabase(':memory:')
    const index = createRagIndexStore(db)
    const store = createStore(db, index.syncChanges)
    const place = store.createPlace({ name: 'Коробка RC', location: 'шкаф', hint: null })
    const [item] = store.addItems(place.id, [{ name: 'Шестерня', details: null }])!
    const generation = index.startGeneration('test-embed')
    let itemJob = index.claimJob('9999-12-31T00:00:00.000Z')!
    if (!itemJob.text.includes('Шестерня')) {
      index.completeJob(itemJob, [1, 0])
      itemJob = index.claimJob('9999-12-31T00:00:00.000Z')!
    }
    db.prepare("UPDATE rag_jobs SET status='failed' WHERE id=?").run(itemJob.id)
    expect(index.getStatus().failed).toBe(1)

    store.updateItem(item!.id, { name: 'Мотор' })
    expect(db.prepare('SELECT status FROM rag_jobs WHERE id=?').get(itemJob.id)).toEqual({ status: 'superseded' })
    expect(index.getStatus().failed).toBe(0)
    const indexer = createIndexer({ index, embeddings: { embed: async () => [[1, 0]] }, clock: { now: () => '9999-12-31T00:00:00.000Z' } })
    while (await indexer.tick(new AbortController().signal)) { /* complete current generation */ }
    expect(index.getStatus()).toMatchObject({ generation, failed: 0, mode: 'ready' })
    db.close()
  })
})
