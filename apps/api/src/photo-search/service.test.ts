import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MockLanguageModelV4 } from 'ai/test'
import { expect, it, vi } from 'vitest'
import { openDatabase } from '../db.ts'
import { createAiAdmission } from '../llm/admission.ts'
import { LlmError } from '../llm/errors.ts'
import { createPhotoStorage } from '../photos.ts'
import { createStore } from '../store.ts'
import { createPhotoSearchRepository } from './repository.ts'
import { createPhotoSearchService } from './service.ts'

const bytes = new Uint8Array([0xff, 0xd8, 0xff, 0x02])

it('повтор после исчерпания бюджета на текстовом шаге продолжает сохранённое распознавание', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gde-photo-service-'))
  const db = openDatabase(':memory:')
  try {
    const vision = new MockLanguageModelV4({ doGenerate: async () => ({
      content: [{ type: 'text', text: JSON.stringify({
        candidates: [{ name: 'Шестигранные ключи', details: null, photoIndexes: [0] }], primaryIndex: 0,
      }) }],
      finishReason: { unified: 'stop', raw: undefined },
      usage: { inputTokens: { total: 10, noCache: 10, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: 20, text: 20, reasoning: undefined } },
      warnings: [],
    }) })
    const searchInventory = vi.fn().mockRejectedValueOnce(new LlmError('budget', undefined)).mockResolvedValueOnce([])
    const photos = createPhotoStorage(dir)
    const deps = {
      repository: createPhotoSearchRepository(db), photos, store: createStore(db), models: { vision, text: vision },
      searchInventory, admission: createAiAdmission(db, { userRequestLimit: 1 }),
    }
    await expect(createPhotoSearchService(deps).create('hex-keys', bytes, 'image/jpeg')).rejects.toMatchObject({ kind: 'budget' })
    const savedNames = await photos.listNames()
    expect(savedNames).toHaveLength(1)

    const service = createPhotoSearchService(deps)
    const result = await service.create('hex-keys', bytes, 'image/jpeg')
    expect(result).toMatchObject({ state: 'results', matches: [], candidates: [{ name: 'Шестигранные ключи' }] })
    expect(await photos.listNames()).toEqual(savedNames)
    expect(vision.doGenerateCalls).toHaveLength(1)
    expect(searchInventory).toHaveBeenLastCalledWith('Шестигранные ключи', expect.any(AbortSignal))
    await expect(service.create('new-search', bytes, 'image/jpeg')).rejects.toMatchObject({ code: 'request_limit' })
  } finally {
    db.close()
    await rm(dir, { recursive: true, force: true })
  }
})

it('объединяет одинаковые запросы выбора, а истечение срока во время поиска возвращает 410', async () => {
  const db = openDatabase(':memory:')
  try {
    const repository = createPhotoSearchRepository(db)
    const expiresAt = 30 * 60_000
    let now = expiresAt - 1000
    repository.create({ id: 'existing', clientRequestId: 'earlier', digest: 'digest', expiresAt })
    repository.describe('existing', { candidates: [
      { id: 'first', name: 'Приёмник P6F', details: null, photoIndexes: [0] },
      { id: 'second', name: 'Приёмник P10F', details: null, photoIndexes: [0] },
    ], primaryId: null })
    let rejectSearch!: (error: Error) => void
    const delayed = new Promise<never>((_, reject) => { rejectSearch = reject })
    const searchInventory = vi.fn(() => delayed)
    const vision = new MockLanguageModelV4()
    const service = createPhotoSearchService({ repository, photos: createPhotoStorage('/unused'), store: createStore(db), models: { vision, text: vision }, searchInventory, now: () => now })

    const first = service.select('existing', { candidateId: 'first' })
    const repeated = service.select('existing', { candidateId: 'first' })
    const expiryChecks = [first, repeated].map((selection) => expect(selection).rejects.toMatchObject({ code: 'photo_search_expired' }))
    await expect(service.select('existing', { candidateId: 'second' })).rejects.toMatchObject({ kind: 'busy' })
    expect(searchInventory).toHaveBeenCalledTimes(1)
    now = expiresAt
    rejectSearch(new DOMException('Aborted', 'TimeoutError'))
    await Promise.all(expiryChecks)
  } finally { db.close() }
})
