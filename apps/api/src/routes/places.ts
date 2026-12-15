import { zValidator } from '@hono/zod-validator'
import { Hono } from 'hono'
import { itemsInput, placeInput, placePatch, recognizeInput } from '@gde/contracts'
import type { Models } from '../llm/models.ts'
import { recognizeItems } from '../llm/recognize.ts'
import type { PhotoStorage } from '../photos.ts'
import type { Store } from '../store.ts'
import { LlmError } from '../llm/errors.ts'

const invalidRequest = {
  error: 'invalid_request' as const,
  message: 'Проверьте введённые данные.',
}

function parseId(value: string): number | null {
  const id = Number(value)
  return Number.isSafeInteger(id) && id > 0 ? id : null
}

export function createPlaceRoutes(store: Store, photos: PhotoStorage, models: Models) {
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
      await Promise.all(deletedFiles.map((fileName) => photos.remove(fileName)))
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
      const placeId = parseId(c.req.param('id'))
      const place = placeId === null ? null : store.getPlace(placeId)
      if (!place) return c.json({ error: 'not_found' as const, message: 'Коробка не найдена.' }, 404)

      const { photoIds } = c.req.valid('json')
      const fileNames = store.getPlacePhotoFiles(place.id, photoIds)
      if (!fileNames) return c.json({ error: 'not_found' as const, message: 'Фото не найдено в этой коробке.' }, 404)

      try {
        const photosForModel = await Promise.all(fileNames.map((fileName) => photos.read(fileName)))
        const items = await recognizeItems(models.vision, {
          photos: photosForModel,
          placeName: place.name,
          hint: place.hint,
          existingNames: place.items.map((item) => item.name),
        })
        return c.json({ items })
      } catch (error) {
        if (!(error instanceof LlmError)) throw error
        if (error.kind === 'timeout') {
          return c.json({
            error: 'llm_timeout' as const,
            message: 'Модель не ответила вовремя. Попробуйте ещё раз.',
          }, 504)
        }
        return c.json({
          error: 'llm_failed' as const,
          message: 'Не удалось получить ответ модели. Попробуйте ещё раз.',
        }, 502)
      }
    })
}
