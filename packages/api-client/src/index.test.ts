import { describe, expect, it, vi } from 'vitest'
import { MockLanguageModelV4 } from 'ai/test'
import { createTestApp } from '@gde/api/testing'
import { createApiClient, ApiRequestError } from './index.ts'
import type { AppDeps } from '@gde/api/app'

type Models = AppDeps['models']

const token = 'client-test-token-123456789012345678'
const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0x00, 0x01])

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

function appFetch(app: ReturnType<typeof createTestApp>): typeof fetch {
  return (input, init) => Promise.resolve(input instanceof Request
    ? app.request(input, init)
    : app.request(String(input), init))
}

describe('shared API client', () => {
  it('проходит путь от коробки до ответа', async () => {
    const models: Models = {
      vision: modelReturning({ items: [{ name: 'Шестерня 18T', details: null }] }),
      text: modelReturning({ matches: [{ placeId: 1, itemIds: [1], confidence: 'exact' }] }),
    }
    const app = createTestApp({ token, models })
    const client = createApiClient({ baseUrl: '', getToken: () => token, onUnauthorized: vi.fn(), fetch: appFetch(app) })

    const place = await client.createPlace({ name: 'Коробка RC', location: 'шкаф', hint: null })
    const photoData = new Uint8Array(new ArrayBuffer(jpeg.byteLength))
    photoData.set(jpeg)
    const photoId = await client.uploadPhoto(place.id, new Blob([photoData], { type: 'image/jpeg' }))
    expect(await client.recognize(place.id, [photoId])).toEqual([{ name: 'Шестерня 18T', details: null }])
    const [item] = await client.addItems(place.id, [{ name: 'Шестерня 18T', details: null }])
    expect(item).toBeDefined()
    expect(await client.ask('Где запчасти для машинки?')).toMatchObject([
      { place: { id: place.id, name: 'Коробка RC' }, photoIds: [photoId], items: [item] },
    ])
    expect((await client.getStorageStatus()).usedBytes).toBe(jpeg.byteLength)
  })

  it('сообщает о неверном токене', async () => {
    const app = createTestApp({ token })
    const onUnauthorized = vi.fn()
    const client = createApiClient({ baseUrl: '', getToken: () => 'wrong-token', onUnauthorized, fetch: appFetch(app) })
    await expect(client.listPlaces()).rejects.toMatchObject({ code: 'unauthorized' })
    expect(onUnauthorized).toHaveBeenCalledTimes(1)
  })

  it('передаёт понятный текст ошибки сервера', async () => {
    const failing = new MockLanguageModelV4({
      doGenerate: async () => {
        const error = new Error('test timeout')
        error.name = 'TimeoutError'
        throw error
      },
    })
    const app = createTestApp({ token, models: { vision: modelReturning({ items: [] }), text: failing } })
    const client = createApiClient({ baseUrl: '', getToken: () => token, onUnauthorized: vi.fn(), fetch: appFetch(app) })
    await client.createPlace({ name: 'Коробка', location: 'шкаф', hint: null })
    await expect(client.ask('Где вещь?')).rejects.toMatchObject({
      code: 'llm_timeout',
      message: 'Модель не ответила вовремя. Попробуйте ещё раз.',
    })
  })

  it('показывает в клиенте текст исчерпанной квоты и недоступности модели', async () => {
    for (const { status, ...payload } of [
      { status: 429, error: 'request_limit', message: 'Лимит AI-запросов на сегодня исчерпан.' },
      { status: 503, error: 'llm_unavailable', message: 'AI-поиск временно недоступен. Попробуйте позже.' },
    ]) {
      const client = createApiClient({
        baseUrl: 'https://api.example.test',
        getToken: () => token,
        onUnauthorized: vi.fn(),
        fetch: async () => new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json' } }),
      })
      await expect(client.ask('Где вещь?')).rejects.toMatchObject({ code: payload.error, message: payload.message })
    }
  })

  it('отличает обрыв сети', async () => {
    const client = createApiClient({
      baseUrl: 'https://api.example.test',
      getToken: () => token,
      onUnauthorized: vi.fn(),
      fetch: async () => { throw new TypeError('network unavailable') },
    })
    await expect(client.listPlaces()).rejects.toBeInstanceOf(ApiRequestError)
    await expect(client.listPlaces()).rejects.toMatchObject({
      code: 'network',
      message: 'Нет связи с сервером. Проверьте интернет.',
    })
  })
})
