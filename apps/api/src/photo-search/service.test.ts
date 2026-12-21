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

function modelResult(text: string) {
  return {
    content: [{ type: 'text' as const, text }], finishReason: { unified: 'stop' as const, raw: undefined },
    usage: { inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: 1, text: 1, reasoning: undefined } }, warnings: [],
  }
}

function modelReturning(text: string) {
  return new MockLanguageModelV4({ doGenerate: async () => modelResult(text) })
}

function visionReturning(output: unknown) {
  return modelReturning(JSON.stringify(output))
}

it('повтор после исчерпания бюджета на текстовом шаге продолжает сохранённое распознавание', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gde-photo-service-'))
  const db = openDatabase(':memory:')
  try {
    const vision = visionReturning({ candidates: [{ name: 'Шестигранные ключи', details: null, photoIndexes: [0] }], primaryIndex: 0 })
    const searchInventory = vi.fn().mockRejectedValueOnce(new LlmError('budget', undefined)).mockResolvedValueOnce([])
    const photos = createPhotoStorage(dir)
    const deps = {
      repository: createPhotoSearchRepository(db), photos, store: createStore(db), models: { vision, text: vision },
      searchInventory, admission: createAiAdmission(db, { userRequestLimit: 1 }),
    }
    await expect(createPhotoSearchService(deps).create('hex-keys', [{ bytes, mediaType: 'image/jpeg' }])).rejects.toMatchObject({ kind: 'budget' })
    const savedNames = await photos.listNames()
    expect(savedNames).toHaveLength(1)

    const service = createPhotoSearchService(deps)
    const result = await service.create('hex-keys', [{ bytes, mediaType: 'image/jpeg' }])
    expect(result).toMatchObject({ state: 'results', matches: [], candidates: [{ name: 'Шестигранные ключи' }] })
    expect(await photos.listNames()).toEqual(savedNames)
    expect(vision.doGenerateCalls).toHaveLength(1)
    expect(searchInventory).toHaveBeenLastCalledWith('Шестигранные ключи', expect.any(AbortSignal))
    await expect(service.create('new-search', [{ bytes, mediaType: 'image/jpeg' }])).rejects.toMatchObject({ code: 'request_limit' })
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

it('передаёт два ракурса одним вызовом Vision и хранит оба индекса кандидата', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gde-photo-angles-'))
  const db = openDatabase(':memory:')
  try {
    const vision = visionReturning({ candidates: [{ name: 'Приёмник', details: 'P10F', photoIndexes: [0, 1] }], primaryIndex: 0 })
    const service = createPhotoSearchService({ repository: createPhotoSearchRepository(db), photos: createPhotoStorage(dir), store: createStore(db), models: { vision, text: vision }, searchInventory: vi.fn().mockResolvedValue([]) })
    const result = await service.create('angles', [{ bytes, mediaType: 'image/jpeg' }, { bytes: new Uint8Array([0xff, 0xd8, 0xff, 3]), mediaType: 'image/jpeg' }])
    expect(result.photoIds).toHaveLength(2)
    expect(result.candidates[0]?.photoIndexes).toEqual([0, 1])
    expect(vision.doGenerateCalls).toHaveLength(1)
  } finally { db.close(); await rm(dir, { recursive: true, force: true }) }
})

it('повторяет только генерацию ответа после сбоя, сохраняя проверенные совпадения', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gde-photo-answer-'))
  const db = openDatabase(':memory:')
  try {
    const vision = visionReturning({ candidates: [{ name: 'Приёмник', details: 'P10F', photoIndexes: [0] }], primaryIndex: 0 })
    const store = createStore(db)
    const place = store.createPlace({ name: 'Мастерская', location: 'Полка 2', hint: null })
    const [item] = store.addItems(place.id, [{ name: 'Приёмник P10F', details: null }])!
    const matches = [{ place: { id: place.id, name: place.name, location: place.location }, photoIds: [], items: [item!], confidence: 'exact' as const }]
    const searchInventory = vi.fn().mockResolvedValue(matches)
    const answerModel = new MockLanguageModelV4({ doGenerate: vi.fn().mockRejectedValueOnce(new Error('answer failed')).mockImplementation(async () => modelResult('Он на полке 2.')) })
    const service = createPhotoSearchService({ repository: createPhotoSearchRepository(db), photos: createPhotoStorage(dir), store, models: { vision, text: answerModel }, searchInventory })
    const partial = await service.create('answer-retry', [{ bytes, mediaType: 'image/jpeg' }], 'Где такой P10F?')
    const search = createPhotoSearchRepository(db).findByRequest('answer-retry')!
    expect(partial).toMatchObject({ answer: null, answerNeedsRefresh: true, matches: [{ items: [{ name: 'Приёмник P10F' }] }] })
    expect(search.selection?.matches).toHaveLength(1)
    const retry = await service.create('answer-retry', [{ bytes, mediaType: 'image/jpeg' }], 'Где такой P10F?')
    expect(retry.answer).toBe('Он на полке 2.')
    expect(vision.doGenerateCalls).toHaveLength(1)
    expect(searchInventory).toHaveBeenCalledTimes(1)
    expect(answerModel.doGenerateCalls).toHaveLength(2)
  } finally { db.close(); await rm(dir, { recursive: true, force: true }) }
})

it('отвечает на вопрос без совпадений, не добавляя неподтверждённое место', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gde-photo-no-match-'))
  const db = openDatabase(':memory:')
  try {
    const vision = visionReturning({ candidates: [{ name: 'Приёмник', details: 'P10F', photoIndexes: [0] }], primaryIndex: 0 })
    const answer = modelReturning('В каталоге не нашлось подтверждённых совпадений.')
    const service = createPhotoSearchService({ repository: createPhotoSearchRepository(db), photos: createPhotoStorage(dir), store: createStore(db), models: { vision, text: answer }, searchInventory: vi.fn().mockResolvedValue([]) })
    const result = await service.create('no-match', [{ bytes, mediaType: 'image/jpeg' }], 'Где такой P10F?')
    expect(result).toMatchObject({ matches: [], answer: expect.stringContaining('не нашлось'), answerSources: [] })
  } finally { db.close(); await rm(dir, { recursive: true, force: true }) }
})

it('выбирает P10F по вопросу из двух разных моделей и отвечает со ссылками только на проверенное совпадение', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gde-photo-guided-target-'))
  const db = openDatabase(':memory:')
  try {
    const store = createStore(db)
    const p10Place = store.createPlace({ name: 'Коробка P10F', location: 'Верхняя полка', hint: null })
    const p6Place = store.createPlace({ name: 'Коробка P6F', location: 'Нижняя полка', hint: null })
    const [p10] = store.addItems(p10Place.id, [{ name: 'Приёмник', details: 'P10F' }])!
    store.addItems(p6Place.id, [{ name: 'Приёмник', details: 'P6F V5' }])
    const question = 'Где ещё есть такой P10F?'
    const vision = visionReturning({ candidates: [
        { name: 'Приёмник', details: 'P6F V5', photoIndexes: [0] },
        { name: 'Приёмник', details: 'P10F', photoIndexes: [0, 1] },
      ], primaryIndex: 1 })
    const answer = modelReturning('Есть запись на верхней полке.')
    const searchInventory = vi.fn().mockResolvedValue([{ place: { id: p10Place.id, name: p10Place.name, location: p10Place.location }, photoIds: [], items: [p10!], confidence: 'exact' as const }])
    const service = createPhotoSearchService({ repository: createPhotoSearchRepository(db), photos: createPhotoStorage(dir), store, models: { vision, text: answer }, searchInventory })
    const result = await service.create('guided-P10F', [{ bytes, mediaType: 'image/jpeg' }, { bytes, mediaType: 'image/jpeg' }], question)
    expect(result.candidates.map(({ details }) => details)).toEqual(['P6F V5', 'P10F'])
    expect(result).toMatchObject({ question, selectedId: result.candidates[1]!.id, query: 'Приёмник P10F', answer: expect.any(String) })
    expect(result.answerSources.flatMap(({ items }) => items.map(({ id }) => id))).toEqual([p10!.id])
    expect(vision.doGenerateCalls.map(({ prompt }) => JSON.stringify(prompt)).join(' ')).toContain(question)
    expect(searchInventory).toHaveBeenCalledWith(expect.stringContaining(question), expect.any(AbortSignal))
  } finally { db.close(); await rm(dir, { recursive: true, force: true }) }
})

it('инвалидирует ответ при смене цели P10F на P6F', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gde-photo-switch-answer-'))
  const db = openDatabase(':memory:')
  try {
    const store = createStore(db)
    const firstPlace = store.createPlace({ name: 'P10F', location: 'Полка 1', hint: null })
    const secondPlace = store.createPlace({ name: 'P6F', location: 'Полка 2', hint: null })
    const [p10] = store.addItems(firstPlace.id, [{ name: 'Приёмник P10F', details: null }])!
    const [p6] = store.addItems(secondPlace.id, [{ name: 'Приёмник P6F V5', details: null }])!
    const vision = visionReturning({ candidates: [
        { name: 'Приёмник', details: 'P10F', photoIndexes: [0] }, { name: 'Приёмник', details: 'P6F V5', photoIndexes: [0] },
      ], primaryIndex: 0 })
    const answer = modelReturning('Подтверждённое место.')
    const searchInventory = vi.fn((query: string) => Promise.resolve([{
      place: query.includes('P6F') ? { id: secondPlace.id, name: secondPlace.name, location: secondPlace.location } : { id: firstPlace.id, name: firstPlace.name, location: firstPlace.location },
      photoIds: [], items: [query.includes('P6F') ? p6! : p10!], confidence: 'exact' as const,
    }]))
    const service = createPhotoSearchService({ repository: createPhotoSearchRepository(db), photos: createPhotoStorage(dir), store, models: { vision, text: answer }, searchInventory })
    const first = await service.create('switch-target', [{ bytes, mediaType: 'image/jpeg' }], 'Где такой приёмник?')
    const second = await service.select(first.id, { candidateId: first.candidates[1]!.id, query: 'Приёмник P6F V5' })
    expect(second.selectedId).toBe(first.candidates[1]!.id)
    expect(second.answerSources.flatMap(({ items }) => items.map(({ id }) => id))).toEqual([p6!.id])
    expect(answer.doGenerateCalls).toHaveLength(2)
  } finally { db.close(); await rm(dir, { recursive: true, force: true }) }
})

it('инвалидирует ответ при перемещении найденной вещи и при повторном POST обновляет поиск и ответ', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gde-photo-stale-answer-'))
  const db = openDatabase(':memory:')
  try {
    const store = createStore(db)
    const firstPlace = store.createPlace({ name: 'Первая коробка', location: 'Полка 1', hint: null })
    const secondPlace = store.createPlace({ name: 'Новая коробка', location: 'Полка 2', hint: null })
    const [item] = store.addItems(firstPlace.id, [{ name: 'Приёмник P10F', details: null }])!
    const vision = visionReturning({ candidates: [{ name: 'Приёмник', details: 'P10F', photoIndexes: [0] }], primaryIndex: 0 })
    const answer = modelReturning('Вещь находится в каталоге.')
    const searchInventory = vi.fn(async () => {
      const current = [store.getPlace(firstPlace.id), store.getPlace(secondPlace.id)].find((place) => place?.items.some((entry) => entry.id === item!.id))!
      const currentItem = current.items.find((entry) => entry.id === item!.id)!
      return [{ place: { id: current.id, name: current.name, location: current.location }, photoIds: current.photoIds, items: [currentItem], confidence: 'exact' as const }]
    })
    const service = createPhotoSearchService({ repository: createPhotoSearchRepository(db), photos: createPhotoStorage(dir), store, models: { vision, text: answer }, searchInventory })
    const input = [{ bytes, mediaType: 'image/jpeg' as const }]
    const first = await service.create('move-answer', input, 'Где такой P10F?')
    expect(first.answerSources[0]?.place.id).toBe(firstPlace.id)
    store.updateItem(item!.id, { placeId: secondPlace.id })
    expect(service.get(first.id)).toMatchObject({ answer: null, answerSources: [], matches: [] })
    const refreshed = await service.create('move-answer', input, 'Где такой P10F?')
    expect(refreshed.answer).toBeTruthy()
    expect(refreshed.answerSources[0]?.place.id).toBe(secondPlace.id)
    expect(vision.doGenerateCalls).toHaveLength(1)
    expect(searchInventory).toHaveBeenCalledTimes(2)
    expect(answer.doGenerateCalls).toHaveLength(2)
  } finally { db.close(); await rm(dir, { recursive: true, force: true }) }
})

it('переигрывает активный запрос этапа 1 после миграции по прежнему SHA фото', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gde-photo-legacy-replay-'))
  const db = openDatabase(':memory:')
  try {
    const repository = createPhotoSearchRepository(db)
    const { createHash } = await import('node:crypto')
    const legacyDigest = createHash('sha256').update(bytes).digest('hex')
    repository.create({ id: 'legacy-search', clientRequestId: 'legacy-key', digest: legacyDigest, expiresAt: Date.now() + 60_000 })
    repository.describe('legacy-search', { candidates: [], primaryId: null })
    const [photo] = await repository.savePhotos('legacy-search', createPhotoStorage(dir), [{ bytes, mediaType: 'image/jpeg' }])
    const service = createPhotoSearchService({ repository, photos: createPhotoStorage(dir), store: createStore(db), models: { vision: new MockLanguageModelV4(), text: new MockLanguageModelV4() }, searchInventory: vi.fn().mockResolvedValue([]) })
    const replay = await service.create('legacy-key', [{ bytes, mediaType: 'image/jpeg' }])
    expect(replay).toMatchObject({ id: 'legacy-search', state: 'unreadable', photoIds: [photo!.id] })
  } finally { db.close(); await rm(dir, { recursive: true, force: true }) }
})

it('объединяет совпадающие повторы POST во время генерации ответа', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gde-photo-parallel-'))
  const db = openDatabase(':memory:')
  let markBegan!: () => void
  let finish!: () => void
  const began = new Promise<void>((resolve) => { markBegan = resolve })
  const finishing = new Promise<void>((resolve) => { finish = resolve })
  try {
    const answer = new MockLanguageModelV4({ doGenerate: async () => {
      markBegan()
      await finishing
      return modelResult('Подтверждённое место.')
    } })
    const vision = visionReturning({ candidates: [{ name: 'Приёмник', details: 'P10F', photoIndexes: [0] }], primaryIndex: 0 })
    const service = createPhotoSearchService({ repository: createPhotoSearchRepository(db), photos: createPhotoStorage(dir), store: createStore(db), models: { vision, text: answer }, searchInventory: vi.fn().mockResolvedValue([]), admission: createAiAdmission(db, { userRequestLimit: 1 }) })
    const input = [{ bytes, mediaType: 'image/jpeg' as const }]
    const first = service.create('parallel', input, 'Где такой P10F?')
    await began
    const repeated = service.create('parallel', input, 'Где такой P10F?')
    finish()
    const results = await Promise.all([first, repeated])
    expect(results[0]).toEqual(results[1])
    expect(answer.doGenerateCalls).toHaveLength(1)
    expect(vision.doGenerateCalls).toHaveLength(1)
    expect(db.prepare('SELECT coalesce(sum(requests), 0) as n FROM ai_daily_usage').get()).toEqual({ n: 1 })
  } finally { finish(); db.close(); await rm(dir, { recursive: true, force: true }) }
})

it('не повторяет поиск и ответ при добавлении пустой коробки', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gde-photo-empty-place-'))
  const db = openDatabase(':memory:')
  try {
    const store = createStore(db)
    const answer = modelReturning('Он на полке.')
    const vision = visionReturning({ candidates: [{ name: 'Приёмник', details: 'P10F', photoIndexes: [0] }], primaryIndex: 0 })
    const searchInventory = vi.fn().mockResolvedValue([])
    const service = createPhotoSearchService({ repository: createPhotoSearchRepository(db), photos: createPhotoStorage(dir), store, models: { vision, text: answer }, searchInventory })
    const input = [{ bytes, mediaType: 'image/jpeg' as const }]
    await service.create('empty-place', input, 'Где такой P10F?')
    store.createPlace({ name: 'Посуда', location: 'Кухня', hint: null })
    await service.create('empty-place', input, 'Где такой P10F?')
    expect(searchInventory).toHaveBeenCalledTimes(1)
    expect(answer.doGenerateCalls).toHaveLength(1)
  } finally { db.close(); await rm(dir, { recursive: true, force: true }) }
})

it('сохраняет вопрос отдельно от фразы и передаёт оба условия при выборе цели', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gde-photo-manual-question-'))
  const db = openDatabase(':memory:')
  try {
    const question = 'Поищи только в гараже'
    const searchInventory = vi.fn().mockResolvedValue([])
    const vision = visionReturning({ candidates: [{ name: 'Приёмник', details: 'P6F V5', photoIndexes: [0] }, { name: 'Приёмник', details: 'P10F', photoIndexes: [0] }], primaryIndex: null })
    const service = createPhotoSearchService({ repository: createPhotoSearchRepository(db), photos: createPhotoStorage(dir), store: createStore(db), models: { vision, text: vision }, searchInventory })
    const result = await service.create('manual-question', [{ bytes, mediaType: 'image/jpeg' }], question)
    const selected = await service.select(result.id, { candidateId: result.candidates[0]!.id, query: 'Приёмник P6F V5' })
    expect(selected.question).toBe(question)
    expect(searchInventory).toHaveBeenCalledWith(expect.stringContaining(question), expect.any(AbortSignal))
  } finally { db.close(); await rm(dir, { recursive: true, force: true }) }
})

it('оставляет фразу выбора короче лимита при вопросе длиной 500 символов', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gde-photo-long-question-'))
  const db = openDatabase(':memory:')
  try {
    const question = 'P10F ' + 'а'.repeat(495)
    const vision = visionReturning({ candidates: [{ name: 'Приёмник', details: 'DumboRC P10F', photoIndexes: [0] }], primaryIndex: 0 })
    const service = createPhotoSearchService({ repository: createPhotoSearchRepository(db), photos: createPhotoStorage(dir), store: createStore(db), models: { vision, text: vision }, searchInventory: vi.fn().mockResolvedValue([]) })
    const first = await service.create('long-question', [{ bytes, mediaType: 'image/jpeg' }], question)
    expect(first.query!.length).toBeLessThanOrEqual(500)
    await expect(service.select(first.id, { candidateId: first.selectedId!, query: first.query! })).resolves.toMatchObject({ state: 'results' })
  } finally { db.close(); await rm(dir, { recursive: true, force: true }) }
})

it('отклоняет уже отменённый запрос до списания квоты и сохранения фото', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gde-photo-abort-'))
  const db = openDatabase(':memory:')
  try {
    const photos = createPhotoStorage(dir)
    const repository = createPhotoSearchRepository(db)
    const vision = new MockLanguageModelV4()
    const service = createPhotoSearchService({ repository, photos, store: createStore(db), models: { vision, text: vision }, searchInventory: vi.fn(), admission: createAiAdmission(db) })
    const controller = new AbortController()
    controller.abort()
    await expect(service.create('cancel-before-start', [{ bytes, mediaType: 'image/jpeg' }], null, controller.signal)).rejects.toMatchObject({ kind: 'timeout' })
    expect(repository.findByRequest('cancel-before-start')).toBeUndefined()
    expect(await photos.listNames()).toEqual([])
    expect(vision.doGenerateCalls).toHaveLength(0)
    expect(db.prepare('SELECT coalesce(sum(requests), 0) as n FROM ai_daily_usage').get()).toEqual({ n: 0 })
  } finally { db.close(); await rm(dir, { recursive: true, force: true }) }
})

it('repeats a selection without a question when the matched item was deleted', async () => {
  const db = openDatabase(':memory:')
  try {
    const store = createStore(db)
    const place = store.createPlace({ name: 'Коробка', location: 'Шкаф', hint: null })
    const [old, replacement] = store.addItems(place.id, [
      { name: 'Ключ', details: null }, { name: 'Ключ запасной', details: null },
    ])!
    const repository = createPhotoSearchRepository(db)
    repository.create({ id: 'search', clientRequestId: 'request', digest: 'digest', expiresAt: Date.now() + 60_000 })
    const candidate = { id: 'key', name: 'Ключ', details: null, photoIndexes: [0] }
    repository.describe('search', { candidates: [candidate], primaryId: candidate.id })
    repository.select('search', { candidateId: candidate.id, query: candidate.name,
      matches: [{ placeId: place.id, itemIds: [old!.id], confidence: 'exact' }] })
    store.deleteItem(old!.id)
    const vision = new MockLanguageModelV4()
    const searchInventory = vi.fn().mockResolvedValue([{ place, photoIds: [], items: [replacement], confidence: 'possible' }])
    const service = createPhotoSearchService({ repository, store, photos: createPhotoStorage('/unused'),
      models: { vision, text: vision }, searchInventory })
    const result = await service.select('search', { candidateId: candidate.id, query: candidate.name })
    expect(result.matches[0]?.items[0]?.id).toBe(replacement!.id)
    expect(vision.doGenerateCalls).toHaveLength(0)
  } finally { db.close() }
})

it('cancels the refreshed lookup on a repeated upload after the previous hit disappears', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gde-repeat-abort-'))
  const db = openDatabase(':memory:')
  try {
    const store = createStore(db)
    const place = store.createPlace({ name: 'Коробка', location: 'Шкаф', hint: null })
    const item = store.addItems(place.id, [{ name: 'Ключ', details: null }])![0]!
    const vision = visionReturning({ candidates: [{ name: 'Ключ', details: null, photoIndexes: [0] }], primaryIndex: 0 })
    const controller = new AbortController()
    const searchInventory = vi.fn()
      .mockResolvedValueOnce([{ place, photoIds: [], items: [item], confidence: 'exact' }])
      .mockImplementationOnce(async () => { controller.abort(); return [] })
    const service = createPhotoSearchService({ repository: createPhotoSearchRepository(db),
      photos: createPhotoStorage(dir), store, models: { vision, text: vision }, searchInventory })
    const input = [{ bytes, mediaType: 'image/jpeg' as const }]
    await service.create('cancel-on-repeat', input)
    store.deleteItem(item.id)
    await expect(service.create('cancel-on-repeat', input, null, controller.signal)).rejects.toMatchObject({ kind: 'timeout' })
  } finally { db.close(); await rm(dir, { recursive: true, force: true }) }
})
