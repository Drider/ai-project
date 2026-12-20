import { randomUUID } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MockLanguageModelV4 } from 'ai/test'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import type { PhotoSearchView } from '@gde/contracts'
import { createApp } from '../app.ts'
import { openDatabase } from '../db.ts'
import { createAiAdmission } from '../llm/admission.ts'
import { createPhotoStorage } from '../photos.ts'
import { createPhotoSearchRepository } from '../photo-search/repository.ts'
import { createPhotoActionService } from '../photo-search/actions.ts'
import { createInventoryService } from '../inventory/service.ts'
import { createStore } from '../store.ts'

const token = 'photo-search-test-token'
const auth = { Authorization: `Bearer ${token}` }
const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0x02])

function modelReturning(value: unknown) {
  return new MockLanguageModelV4({
    doGenerate: async () => ({
      content: [{ type: 'text', text: JSON.stringify(value) }],
      finishReason: { unified: 'stop', raw: undefined },
      usage: { inputTokens: { total: 10, noCache: 10, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: 20, text: 20, reasoning: undefined } },
      warnings: [],
    }),
  })
}

const gp = { name: 'Аккумулятор GP', details: 'ReENERGY 1000', photoIndexes: [0] }
const receivers = {
  candidates: [
    { name: 'Приёмник', details: 'P10F', photoIndexes: [0] },
    { name: 'Приёмник', details: 'P6F V5', photoIndexes: [0] },
  ],
  primaryIndex: null,
}

let db: ReturnType<typeof openDatabase>
let dir: string
let now: number
const start = Date.parse('2026-12-20T09:00:00Z')

beforeEach(async () => {
  db = openDatabase(':memory:')
  dir = await mkdtemp(join(tmpdir(), 'gde-photo-search-'))
  now = start
})

afterEach(async () => {
  db.close()
  await rm(dir, { recursive: true, force: true })
})

function setup(description: unknown, foundItem = 'Аккумулятор GP', assistant?: MockLanguageModelV4) {
  const store = createStore(db)
  const place = store.createPlace({ name: 'Батарейки и RC', location: 'Шкаф', hint: null })
  const [inventoryItem] = store.addItems(place.id, [{ name: foundItem, details: null }])!
  const vision = modelReturning(description)
  const text = modelReturning({ matches: [{ placeId: place.id, itemIds: [inventoryItem!.id], confidence: 'exact' }] })
  const photoSearch = { repository: createPhotoSearchRepository(db), photos: createPhotoStorage(join(dir, 'temporary')), now: () => now }
  const photos = createPhotoStorage(join(dir, 'inventory'))
  const photoActions = createPhotoActionService({
    db,
    inventory: createInventoryService(db),
    searches: photoSearch.repository,
    sourcePhotos: photoSearch.photos,
    itemPhotos: photos,
    clock: { now: () => new Date(now).toISOString() },
  })
  const opts = {
    store, models: { vision, text, ...(assistant ? { assistant } : {}) }, token, corsOrigins: [], gitSha: 'test', photoWarningBytes: 1000,
    photos, admission: createAiAdmission(db, { userRequestLimit: 2 }), photoSearch, photoActions,
  }
  const app = createApp(opts)

  const upload = (key = 'request-1', headers = auth, bytes = jpeg, count = 1, question?: string, signal?: AbortSignal) => {
    const form = new FormData()
    form.set('clientRequestId', key)
    for (let i = 0; i < count; i++) form.append('photos', new File([bytes], 'capture.jpg'))
    if (question !== undefined) form.set('question', question)
    return app.request('/api/photo-searches', { method: 'POST', headers, body: form, signal })
  }
  const select = (id: string, candidateId: string, query?: string) => app.request(`/api/photo-searches/${id}/select`, {
    method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' }, body: JSON.stringify({ candidateId, query }),
  })
  return { app, opts, upload, select, vision, text, inventoryItem: inventoryItem!, place, store }
}

async function view(response: Response): Promise<PhotoSearchView> {
  expect(response.status, await response.clone().text()).toBe(200)
  return response.json()
}

describe('photo search routes', () => {
  it('находит GP по чёткой цели и повторяет запрос без новой квоты, загрузки или модели', async () => {
    const { app, upload, opts, vision, text, inventoryItem } = setup({ candidates: [gp], primaryIndex: 0 })
    const [first, repeated] = await Promise.all([upload(), upload()])
    const result = await view(first)
    expect(result).toMatchObject({ state: 'results', matches: [{ items: [{ id: inventoryItem.id }] }] })
    expect(await view(repeated)).toEqual(result)
    const restarted = createApp(opts)
    expect(await view(await restarted.request(`/api/photo-searches/${result.id}`, { headers: auth }))).toEqual(result)
    expect(vision.doGenerateCalls).toHaveLength(1)
    expect(text.doGenerateCalls).toHaveLength(1)
    expect((await upload('request-1', auth, new Uint8Array([0xff, 0xd8, 0xff, 1]))).status).toBe(409)
    const second = await view(await upload('request-2'))
    expect((await upload('request-3')).status).toBe(429)

    const photo = await app.request(`/api/photo-searches/${result.id}/photos/${result.photoIds[0]}`, { headers: auth })
    expect(photo.status).toBe(200)
    expect(photo.headers.get('cache-control')).toBe('no-store')
    expect(new Uint8Array(await photo.arrayBuffer())).toEqual(jpeg)
    expect((await app.request(`/api/photo-searches/${result.id}/photos/${second.photoIds[0]}`, { headers: auth })).status).toBe(404)
    expect((await app.request(`/api/photo-searches/${result.id}/photos/${result.photoIds[0]}`)).status).toBe(401)
  })

  it('возвращает карточки при сбое ответа и позволяет повторить только ответ', async () => {
    const assistant = new MockLanguageModelV4({ doGenerate: vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue({
      content: [{ type: 'text', text: 'Он на верхней полке.' }], finishReason: { unified: 'stop', raw: undefined },
      usage: { inputTokens: { total: 10, noCache: 10 }, outputTokens: { total: 10, text: 10 } }, warnings: [],
    }) })
    const { upload, select, vision, text, inventoryItem } = setup({ candidates: [gp], primaryIndex: 0 }, 'Аккумулятор GP', assistant)
    const result = await view(await upload('retry-answer', auth, jpeg, 1, 'Где такой аккумулятор?'))
    expect(result).toMatchObject({ answer: null, answerNeedsRefresh: true, matches: [{ items: [{ id: inventoryItem.id }] }] })
    const retried = await view(await select(result.id, result.selectedId!, result.query!))
    expect(retried.answer).toBe('Он на верхней полке.')
    expect(vision.doGenerateCalls).toHaveLength(1)
    expect(text.doGenerateCalls).toHaveLength(1)
    expect(assistant.doGenerateCalls).toHaveLength(2)
  })

  it('откладывает поиск до выбора приёмника и принимает исправленную фразу без нового Vision', async () => {
    const { upload, select, vision, text, inventoryItem } = setup(receivers, 'Приёмник P6F V5')
    const result = await view(await upload())
    expect(result).toMatchObject({ state: 'choose', selectedId: null, matches: [] })
    expect(result.candidates.map((candidate) => candidate.details)).toEqual(['P10F', 'P6F V5'])
    expect(text.doGenerateCalls).toHaveLength(0)

    const candidateId = result.candidates[1]!.id
    const selected = await view(await select(result.id, candidateId))
    expect(selected).toMatchObject({ state: 'results', selectedId: candidateId, matches: [{ items: [{ id: inventoryItem.id }] }] })
    expect(JSON.stringify(text.doGenerateCalls[0]?.prompt)).toContain('P6F V5')
    await view(await select(result.id, result.candidates[0]!.id, 'Приёмник P10F маркировка'))
    expect(JSON.stringify(text.doGenerateCalls[1]?.prompt)).toContain('Приёмник P10F маркировка')
    expect(vision.doGenerateCalls).toHaveLength(1)
  })

  it('показывает неразборчивый кадр без текстового поиска', async () => {
    const { upload, text } = setup({ candidates: [], primaryIndex: null })
    expect(await view(await upload())).toMatchObject({ state: 'unreadable', matches: [], candidates: [] })
    expect(text.doGenerateCalls).toHaveLength(0)
  })

  it('отклоняет загрузку без токена', async () => {
    const { upload, vision } = setup({ candidates: [gp], primaryIndex: 0 })
    expect((await upload('request-1', {} as typeof auth)).status).toBe(401)
    expect(vision.doGenerateCalls).toHaveLength(0)
  })

  it('принимает от одного до трёх фото с вопросом, отклоняет ноль, четыре и слишком большой файл', async () => {
    const { upload, vision } = setup({ candidates: [gp], primaryIndex: 0 })
    expect((await upload('zero', auth, jpeg, 0)).status).toBe(400)
    const single = await view(await upload('one', auth, jpeg, 1, 'Где такой аккумулятор?'))
    expect(single.photoIds).toHaveLength(1)
    const triple = await view(await upload('three', auth, jpeg, 3, 'Где такой аккумулятор?'))
    expect(triple.photoIds).toHaveLength(3)
    expect(triple).toMatchObject({ question: 'Где такой аккумулятор?', answer: expect.any(String) })
    expect(JSON.stringify(vision.doGenerateCalls)).toContain('Где такой аккумулятор?')
    expect((await upload('four', auth, jpeg, 4)).status).toBe(400)
    expect((await upload('large', auth, new Uint8Array(10 * 1024 * 1024 + 1), 1)).status).toBe(413)
    expect(vision.doGenerateCalls).toHaveLength(2)
  })

  it('отменяет распознавание при отмене загрузки клиентом', async () => {
    const { upload, vision } = setup({ candidates: [gp], primaryIndex: 0 })
    const controller = new AbortController()
    controller.abort()
    expect((await upload('cancelled', auth, jpeg, 1, undefined, controller.signal)).status).toBe(504)
    expect(vision.doGenerateCalls).toHaveLength(0)
  })

  it('разрешает читать до 29:59 и прекращает доступ на 30:00 до запуска очистки', async () => {
    const { upload, app } = setup({ candidates: [gp], primaryIndex: 0 })
    const result = await view(await upload())
    const path = `/api/photo-searches/${result.id}`
    const photoPath = `${path}/photos/${result.photoIds[0]}`
    now = start + 29 * 60_000 + 59_000
    expect((await app.request(photoPath, { headers: auth })).status).toBe(200)
    now = start + 30 * 60_000
    expect((await app.request(photoPath, { headers: auth })).status).toBe(410)
    expect((await app.request(path, { headers: auth })).status).toBe(410)
    expect((await upload()).status).toBe(410)
  })

  it('подтверждает новую вещь через API и закрепляет только выбранное фото', async () => {
    const { app, upload, place, store } = setup({ candidates: [gp], primaryIndex: 0 })
    const search = await view(await upload('save-item'))
    const preparedResponse = await app.request(`/api/photo-searches/${search.id}/photo-actions`, {
      method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        clientRequestId: randomUUID(), candidateId: search.selectedId, placeId: place.id,
        name: 'GP ReENERGY 1000', details: 'Новый аккумулятор', photoIds: [search.photoIds[0]],
      }),
    })
    expect(preparedResponse.status, await preparedResponse.clone().text()).toBe(200)
    expect(preparedResponse.headers.get('cache-control')).toBe('no-store')
    const prepared = await preparedResponse.json() as { id: string; status: string }
    expect(prepared.status).toBe('pending')

    const confirmedResponse = await app.request(`/api/photo-item-actions/${prepared.id}/decision`, {
      method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' }, body: JSON.stringify({ decision: 'confirm' }),
    })
    expect(confirmedResponse.status).toBe(200)
    const confirmed = await confirmedResponse.json() as { status: string; receipt?: { itemId: number; photoIds: number[] } }
    expect(confirmed).toMatchObject({ status: 'committed', receipt: { itemId: expect.any(Number), photoIds: [expect.any(Number)] } })
    expect(store.getPlace(place.id)?.items.at(-1)).toMatchObject({ name: 'GP ReENERGY 1000', photoIds: confirmed.receipt?.photoIds })
    const loaded = await app.request(`/api/items/${confirmed.receipt?.itemId}/photos/${confirmed.receipt?.photoIds[0]}/file`, { headers: auth })
    expect(loaded.status).toBe(200)
    expect(new Uint8Array(await loaded.arrayBuffer())).toEqual(jpeg)

    const replay = await app.request(`/api/photo-item-actions/${prepared.id}`, { headers: auth })
    expect(replay.status).toBe(200)
    expect(replay.headers.get('cache-control')).toBe('no-store')
    expect(await replay.json()).toEqual(confirmed)
  })

  it('дополняет найденную существующую вещь через API без создания дубля', async () => {
    const { app, upload, place, store, inventoryItem } = setup({ candidates: [gp], primaryIndex: 0 })
    const search = await view(await upload('update-item'))
    const preparedResponse = await app.request(`/api/photo-searches/${search.id}/photo-actions`, {
      method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mode: 'update', clientRequestId: randomUUID(), candidateId: search.selectedId, itemId: inventoryItem.id,
        details: 'Найдено в коробке; маркировка ReENERGY 1000.', photoIds: [search.photoIds[0]],
      }),
    })
    expect(preparedResponse.status, await preparedResponse.clone().text()).toBe(200)
    expect(preparedResponse.headers.get('cache-control')).toBe('no-store')
    const prepared = await preparedResponse.json() as { id: string; type: string; status: string; preview: Record<string, unknown> }
    expect(prepared).toMatchObject({ type: 'update_photo_item', status: 'pending', preview: { operation: 'update_photo_item', item: { id: inventoryItem.id }, place: { id: place.id } } })

    const confirmedResponse = await app.request(`/api/photo-item-actions/${prepared.id}/decision`, {
      method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' }, body: JSON.stringify({ decision: 'confirm' }),
    })
    expect(confirmedResponse.status).toBe(200)
    const confirmed = await confirmedResponse.json() as { status: string; receipt?: { itemId: number; photoIds: number[] } }
    expect(confirmed).toMatchObject({ status: 'committed', receipt: { itemId: inventoryItem.id, photoIds: [expect.any(Number)] } })
    expect(store.getPlace(place.id)?.items).toHaveLength(1)
    expect(store.getPlace(place.id)?.items[0]).toMatchObject({ id: inventoryItem.id, details: 'Найдено в коробке; маркировка ReENERGY 1000.', photoIds: confirmed.receipt?.photoIds })
  })
})
