import { zValidator } from '@hono/zod-validator'
import { Hono } from 'hono'
import { itemPatch } from '@gde/contracts'
import type { PhotoStorage } from '../photos.ts'
import type { Store } from '../store.ts'
import { removeUnownedPhotoFile } from './photo-file-removal.ts'

const invalidRequest = {
  error: 'invalid_request' as const,
  message: 'Проверьте введённые данные.',
}

function parseId(value: string): number | null {
  const id = Number(value)
  return Number.isSafeInteger(id) && id > 0 ? id : null
}

export function createItemRoutes(store: Store, photos: PhotoStorage) {
  return new Hono()
    .patch('/items/:id', zValidator('json', itemPatch, (result, c) => {
      if (!result.success) return c.json(invalidRequest, 400)
    }), (c) => {
      const id = parseId(c.req.param('id'))
      const item = id === null ? null : store.updateItem(id, c.req.valid('json'))
      if (!item) return c.json({ error: 'not_found' as const, message: 'Вещь или коробка не найдена.' }, 404)
      return c.json(item)
    })
    .delete('/items/:id', async (c) => {
      const id = parseId(c.req.param('id'))
      const fileNames = id === null ? null : store.getItemPhotoFiles(id)
      if (id === null || !fileNames || !store.deleteItem(id)) {
        return c.json({ error: 'not_found' as const, message: 'Вещь не найдена.' }, 404)
      }
      await Promise.all(fileNames.map((fileName) => removeUnownedPhotoFile(store, photos, fileName)))
      return c.body(null, 204)
    })
}
