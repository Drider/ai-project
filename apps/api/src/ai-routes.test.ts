import { beforeEach, describe, expect, it } from 'vitest'
import { MockLanguageModelV4 } from 'ai/test'
import { wrapLanguageModel } from 'ai'
import type { Models } from './llm/models.ts'
import { createAiAdmission } from './llm/admission.ts'
import { openDatabase } from './db.ts'
import { createModelMetricsMiddleware } from './telemetry/metrics.ts'
import { createTestApp } from './testing.ts'

const token = 'ai-route-test-token-123456789012345678'
const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }
const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0x00])

function modelReturning(value: unknown) {
  return new MockLanguageModelV4({
    doGenerate: async () => ({
      content: [{ type: 'text', text: JSON.stringify(value) }],
      finishReason: { unified: 'stop', raw: undefined },
      usage: {
        inputTokens: { total: 10, noCache: 10, cacheRead: undefined, cacheWrite: undefined },
        outputTokens: { total: 20, text: 20, reasoning: undefined },
      },
      warnings: [],
    }),
  })
}

function modelFailing(name: string) {
  return new MockLanguageModelV4({
    doGenerate: async () => {
      const error = new Error('test-only failure')
      error.name = name
      throw error
    },
  })
}

function createModels(vision: MockLanguageModelV4, text: MockLanguageModelV4): Models {
  return { vision, text }
}

async function createPlace(name = 'Коробка RC') {
  const response = await app.request('/api/places', {
    method: 'POST', headers,
    body: JSON.stringify({ name, location: 'шкаф', hint: 'запчасти для машинки' }),
  })
  expect(response.status).toBe(201)
  return await response.json() as { id: number }
}

async function addItem(placeId: number) {
  const response = await app.request(`/api/places/${placeId}/items`, {
    method: 'POST', headers,
    body: JSON.stringify({ items: [{ name: 'Шестерня 18T', details: null }] }),
  })
  expect(response.status).toBe(201)
  return (await response.json() as { id: number }[])[0]!
}

async function uploadPhoto(placeId: number) {
  const form = new FormData()
  const bytes = new Uint8Array(new ArrayBuffer(jpeg.byteLength))
  bytes.set(jpeg)
  form.set('file', new File([bytes], 'box.jpg', { type: 'image/jpeg' }))
  const response = await app.request(`/api/places/${placeId}/photos`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
    body: form,
  })
  expect(response.status).toBe(201)
  return (await response.json() as { id: number }).id
}

let app: ReturnType<typeof createTestApp>

beforeEach(() => {
  app = createTestApp({ token })
})

describe('recognize and ask API routes', () => {
  it('возвращает черновик и ничего не сохраняет', async () => {
    const vision = modelReturning({ items: [{ name: 'Шестерня', details: null }] })
    app = createTestApp({ token, models: createModels(vision, modelReturning({ matches: [] })) })
    const place = await createPlace()
    const photoId = await uploadPhoto(place.id)

    const response = await app.request(`/api/places/${place.id}/recognize`, {
      method: 'POST', headers,
      body: JSON.stringify({ photoIds: [photoId] }),
    })
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ items: [{ name: 'Шестерня', details: null }] })
    expect((await (await app.request(`/api/places/${place.id}`, { headers })).json()).items).toEqual([])
  })

  it('не распознаёт фото из чужой коробки', async () => {
    const vision = modelReturning({ items: [] })
    app = createTestApp({ token, models: createModels(vision, modelReturning({ matches: [] })) })
    const owner = await createPlace('Коробка с фото')
    const other = await createPlace('Другая коробка')
    const photoId = await uploadPhoto(owner.id)

    const response = await app.request(`/api/places/${other.id}/recognize`, {
      method: 'POST', headers,
      body: JSON.stringify({ photoIds: [photoId] }),
    })
    expect(response.status).toBe(404)
    expect(vision.doGenerateCalls).toHaveLength(0)
  })

  it('отвечает коробкой и вещами из базы', async () => {
    const text = modelReturning({ matches: [{ placeId: 1, itemIds: [1], confidence: 'exact' }] })
    app = createTestApp({ token, models: createModels(modelReturning({ items: [] }), text) })
    const place = await createPlace()
    const addedItem = await addItem(place.id)
    const photoId = await uploadPhoto(place.id)

    const response = await app.request('/api/ask', {
      method: 'POST', headers,
      body: JSON.stringify({ question: 'Где запчасти для машинки?' }),
    })
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      matches: [{
        place: { id: place.id, name: 'Коробка RC', location: 'шкаф' },
        photoIds: [photoId],
        items: [{ id: addedItem.id, placeId: place.id, name: 'Шестерня 18T', details: null, photoIds: [] }],
        confidence: 'exact',
      }],
    })
  })

  it('понижает уверенность, если вещь перенесли, пока модель готовила ответ', async () => {
    let startModel: () => void = () => {}
    let releaseModel: () => void = () => {}
    const modelStarted = new Promise<void>((resolve) => { startModel = resolve })
    const modelGate = new Promise<void>((resolve) => { releaseModel = resolve })
    const text = new MockLanguageModelV4({
      doGenerate: async () => {
        startModel()
        await modelGate
        return {
          content: [{ type: 'text', text: JSON.stringify({ matches: [{ placeId: 1, itemIds: [1], confidence: 'exact' }] }) }],
          finishReason: { unified: 'stop', raw: undefined },
          usage: {
            inputTokens: { total: 10, noCache: 10, cacheRead: undefined, cacheWrite: undefined },
            outputTokens: { total: 20, text: 20, reasoning: undefined },
          },
          warnings: [],
        }
      },
    })
    app = createTestApp({ token, models: createModels(modelReturning({ items: [] }), text) })
    const source = await createPlace('Исходная коробка')
    const destination = await createPlace('Новая коробка')
    const item = await addItem(source.id)

    const askPromise = app.request('/api/ask', {
      method: 'POST', headers,
      body: JSON.stringify({ question: 'Где шестерня?' }),
    })
    await modelStarted

    const moveResponse = await app.request(`/api/items/${item.id}`, {
      method: 'PATCH', headers,
      body: JSON.stringify({ placeId: destination.id }),
    })
    expect(moveResponse.status).toBe(200)
    releaseModel()

    const response = await askPromise
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      matches: [{
        place: { id: source.id, name: 'Исходная коробка', location: 'шкаф' },
        photoIds: [],
        items: [],
        confidence: 'possible',
      }],
    })
  })

  it('не вызывает модель при пустой базе', async () => {
    const text = modelReturning({ matches: [] })
    app = createTestApp({ token, models: createModels(modelReturning({ items: [] }), text) })
    const response = await app.request('/api/ask', {
      method: 'POST', headers,
      body: JSON.stringify({ question: 'Где запчасти для машинки?' }),
    })
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ matches: [] })
    expect(text.doGenerateCalls).toHaveLength(0)
  })

  it('кэширует одинаковый поиск и показывает владельцу сообщение об исчерпанной квоте', async () => {
    const db = openDatabase(':memory:')
    const admission = createAiAdmission(db, { userRequestLimit: 2 })
    const text = modelReturning({ matches: [{ placeId: 1, itemIds: [1], confidence: 'exact' }] })
    app = createTestApp({ token, admission, models: createModels(modelReturning({ items: [] }), text) })
    const place = await createPlace()
    await addItem(place.id)

    const ask = () => app.request('/api/ask', { method: 'POST', headers, body: JSON.stringify({ question: 'Где шестерня?' }) })
    expect((await ask()).status).toBe(200)
    expect((await ask()).status).toBe(200)
    expect(text.doGenerateCalls).toHaveLength(1)
    const limited = await ask()
    expect(limited.status).toBe(429)
    expect(limited.headers.get('retry-after')).toBeTruthy()
    expect(await limited.json()).toMatchObject({ error: 'request_limit', message: expect.stringContaining('00:00') })
    expect(admission.status().cacheHits).toBe(1)
    db.close()
  })

  it('обслуживает параллельную серию с заданной параллельностью и возвращает понятный ответ при отключённой модели', async () => {
    const db = openDatabase(':memory:')
    const admission = createAiAdmission(db, { maxConcurrent: 3, maxQueue: 16, queueTimeoutMs: 12_000, attemptTimeoutMs: 15_000, maxRetries: 0, reserveMicroRub: 1 })
    let active = 0
    let peak = 0
    const slowModel = new MockLanguageModelV4({
      modelId: 'deepseek/deepseek-v4.1-flash',
      doGenerate: async () => {
        active++
        peak = Math.max(peak, active)
        try {
          await new Promise((resolve) => setTimeout(resolve, 30))
          return { content: [{ type: 'text', text: JSON.stringify({ matches: [] }) }], finishReason: { unified: 'stop', raw: undefined }, usage: { inputTokens: { total: 40, noCache: 40, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: 5, text: 5, reasoning: undefined } }, warnings: [] }
        } finally { active-- }
      },
    })
    const boundedText = wrapLanguageModel({ model: slowModel, middleware: createModelMetricsMiddleware('ask', admission) })
    app = createTestApp({ token, admission, models: { vision: modelReturning({ items: [] }), text: boundedText } })
    await createPlace()
    const requests = Array.from({ length: 10 }, (_, index) => app.request('/api/ask', { method: 'POST', headers, body: JSON.stringify({ question: `Найди вещь номер ${index}` }) }))
    const responses = await Promise.all(requests)
    expect(responses.every((response) => response.status === 200)).toBe(true)
    expect(slowModel.doGenerateCalls).toHaveLength(10)
    expect(peak).toBe(3)

    const failedModel = new MockLanguageModelV4({
      modelId: 'deepseek/deepseek-v4.1-flash',
      doGenerate: async () => { const error = new Error('test provider is disabled') as Error & { statusCode: number }; error.statusCode = 503; throw error },
    })
    const disabledText = wrapLanguageModel({ model: failedModel, middleware: createModelMetricsMiddleware('ask', admission) })
    app = createTestApp({ token, admission, models: { vision: modelReturning({ items: [] }), text: disabledText } })
    await createPlace()
    const unavailable = await app.request('/api/ask', { method: 'POST', headers, body: JSON.stringify({ question: 'Уникальный запрос при отключённой модели' }) })
    expect(unavailable.status).toBe(502)
    expect(await unavailable.json()).toMatchObject({ error: 'llm_failed', message: expect.stringContaining('Попробуйте ещё раз') })
    await app.request('/api/ask', { method: 'POST', headers, body: JSON.stringify({ question: 'Запрос при отключённой модели два' }) })
    const circuitOpen = await app.request('/api/ask', { method: 'POST', headers, body: JSON.stringify({ question: 'Запрос при отключённой модели три' }) })
    expect(circuitOpen.status).toBe(503)
    expect(await circuitOpen.json()).toMatchObject({ error: 'llm_unavailable', message: expect.stringContaining('временно недоступен') })
    db.close()
  })

  it('отклоняет пустой вопрос', async () => {
    const response = await app.request('/api/ask', {
      method: 'POST', headers,
      body: JSON.stringify({ question: '   ' }),
    })
    expect(response.status).toBe(400)
    expect((await response.json()).error).toBe('invalid_request')
  })

  it('сообщает о таймауте модели', async () => {
    app = createTestApp({ token, models: createModels(modelReturning({ items: [] }), modelFailing('TimeoutError')) })
    await createPlace()
    const response = await app.request('/api/ask', {
      method: 'POST', headers,
      body: JSON.stringify({ question: 'Где запчасти?' }),
    })
    expect(response.status).toBe(504)
    expect(await response.json()).toEqual({
      error: 'llm_timeout',
      message: 'Модель не ответила вовремя. Попробуйте ещё раз.',
    })
  })

  it('сообщает о сбое модели', async () => {
    app = createTestApp({ token, models: createModels(modelReturning({ items: [] }), modelFailing('Error')) })
    await createPlace()
    const response = await app.request('/api/ask', {
      method: 'POST', headers,
      body: JSON.stringify({ question: 'Где запчасти?' }),
    })
    expect(response.status).toBe(502)
    expect(await response.json()).toEqual({
      error: 'llm_failed',
      message: 'Не удалось получить ответ модели. Попробуйте ещё раз.',
    })
  })
})
