import { createHash } from 'node:crypto'
import { zValidator } from '@hono/zod-validator'
import { Hono } from 'hono'
import { itemsInput, placeInput, placePatch, recognizeInput } from '@gde/contracts'
import type { Models } from '../llm/models.ts'
import { getModelId } from '../llm/models.ts'
import { recordAiRequest } from '../telemetry/metrics.ts'
import { recognizeItems } from '../llm/recognize.ts'
import type { PhotoStorage } from '../photos.ts'
import type { Store } from '../store.ts'
import { removeUnownedPhotoFile } from './photo-file-removal.ts'
import { LlmError } from '../llm/errors.ts'
import type { createAiAdmission } from '../llm/admission.ts'

const invalidRequest = {
  error: 'invalid_request' as const,
  message: 'Проверьте введённые данные.',
}

function parseId(value: string): number | null {
  const id = Number(value)
  return Number.isSafeInteger(id) && id > 0 ? id : null
}

type AiAdmission = ReturnType<typeof createAiAdmission>
const RECOGNIZE_REQUEST_DEADLINE_MS = 90_000

export function createPlaceRoutes(store: Store, photos: PhotoStorage, models: Models, admission?: AiAdmission) {
  return new Hono()
    .get('/places', (c) => c.json(store.listPlaces()))
    .post('/places', zValidator('json', placeInput, (result, c) => {
      if (!result.success) return c.json(invalidRequest, 400)
    }), (c) => c.json(store.createPlace(c.req.valid('json')), 201))
    .get('/places/:id', (c) => {
      const id = parseId(c.req.param('id'))
      const place = id === null ? null : store.getPlace(id)
      if (!place) return c.json({ error: 'not_found' as const, message: 'Коробка не найдена.' }, 404)
      return c.json(place)
    })
    .patch('/places/:id', zValidator('json', placePatch, (result, c) => {
      if (!result.success) return c.json(invalidRequest, 400)
    }), (c) => {
      const id = parseId(c.req.param('id'))
      const place = id === null ? null : store.updatePlace(id, c.req.valid('json'))
      if (!place) return c.json({ error: 'not_found' as const, message: 'Коробка не найдена.' }, 404)
      return c.json(place)
    })
    .delete('/places/:id', async (c) => {
      const id = parseId(c.req.param('id'))
      const deletedFiles = id === null ? null : store.deletePlace(id)
      if (!deletedFiles) return c.json({ error: 'not_found' as const, message: 'Коробка не найдена.' }, 404)
      await Promise.all(deletedFiles.map((fileName) => removeUnownedPhotoFile(store, photos, fileName)))
      return c.body(null, 204)
    })
    .post('/places/:id/items', zValidator('json', itemsInput, (result, c) => {
      if (!result.success) return c.json(invalidRequest, 400)
    }), (c) => {
      const id = parseId(c.req.param('id'))
      const items = id === null ? null : store.addItems(id, c.req.valid('json').items)
      if (!items) return c.json({ error: 'not_found' as const, message: 'Коробка не найдена.' }, 404)
      return c.json(items, 201)
    })
    .post('/places/:id/recognize', zValidator('json', recognizeInput, (result, c) => {
      if (!result.success) return c.json(invalidRequest, 400)
    }), async (c) => {
      const requestStarted = performance.now()
      const placeId = parseId(c.req.param('id'))
      const place = placeId === null ? null : store.getPlace(placeId)
      if (!place) return c.json({ error: 'not_found' as const, message: 'Коробка не найдена.' }, 404)

      const { photoIds } = c.req.valid('json')
      const fileNames = store.getPlacePhotoFiles(place.id, photoIds)
      if (!fileNames) return c.json({ error: 'not_found' as const, message: 'Фото не найдено в этой коробке.' }, 404)

      const quota = admission?.consumeRequest('owner')
      if (quota && !quota.allowed) {
        recordAiRequest('recognize', 'rejected', (performance.now() - requestStarted) / 1000)
        c.header('Retry-After', String(Math.max(1, Math.ceil((Date.parse(quota.resetAt) - Date.now()) / 1000))))
        return c.json({ error: 'request_limit' as const, message: 'Лимит AI-запросов на сегодня исчерпан. Новые запросы будут доступны после 00:00 по Москве.', resetAt: quota.resetAt }, 429)
      }

      let outcome: 'success' | 'error' | 'rejected' = 'success'
      const requestSignal = AbortSignal.timeout(RECOGNIZE_REQUEST_DEADLINE_MS)
      try {
        const photosForModel = await Promise.all(fileNames.map((fileName) => photos.read(fileName)))
        const recognitionInput = {
          photos: photosForModel,
          placeName: place.name,
          hint: place.hint,
          existingNames: place.items.map((item) => item.name),
        }
        const digest = createHash('sha256')
          .update(JSON.stringify({ model: getModelId(models.vision), placeName: place.name, hint: place.hint, existingNames: recognitionInput.existingNames }))
        for (const photo of photosForModel) digest.update(photo.mediaType).update(photo.data)
        const items = admission
          ? (await admission.getOrLoad(`recognize:${digest.digest('hex')}`, () => recognizeItems(models.vision, recognitionInput, undefined, requestSignal), requestSignal)).value
          : await recognizeItems(models.vision, recognitionInput, undefined, requestSignal)
        return c.json({ items })
      } catch (error) {
        if (requestSignal.aborted) {
          outcome = 'error'
          return c.json({ error: 'llm_timeout' as const, message: 'Распознавание заняло слишком много времени. Попробуйте ещё раз.' }, 504)
        }
        if (!(error instanceof LlmError)) { outcome = 'error'; throw error }
        outcome = error.kind === 'failed' || error.kind === 'timeout' ? 'error' : 'rejected'
        if (error.kind === 'timeout') {
          return c.json({
            error: 'llm_timeout' as const,
            message: 'Модель не ответила вовремя. Попробуйте ещё раз.',
          }, 504)
        }
        if (error.kind === 'budget') {
          const resetAt = admission?.budgetStatus().resetAt
          if (resetAt) c.header('Retry-After', String(Math.max(1, Math.ceil((Date.parse(resetAt) - Date.now()) / 1000))))
          return c.json({ error: 'ai_budget_exhausted' as const, message: 'Дневной бюджет AI исчерпан. Попробуйте после 00:00 по Москве.', ...(resetAt ? { resetAt } : {}) }, 503)
        }
        if (error.kind === 'busy') {
          c.header('Retry-After', '5')
          return c.json({ error: 'ai_busy' as const, message: 'Сейчас много запросов. Попробуйте через несколько секунд.' }, 503)
        }
        if (error.kind === 'unavailable') {
          return c.json({ error: 'llm_unavailable' as const, message: 'Распознавание временно недоступно. Добавьте вещи вручную или попробуйте позже.' }, 503)
        }
        return c.json({
          error: 'llm_failed' as const,
          message: 'Не удалось получить ответ модели. Попробуйте ещё раз.',
        }, 502)
      } finally {
        recordAiRequest('recognize', outcome, (performance.now() - requestStarted) / 1000)
      }
    })
}
