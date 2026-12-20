import { Hono } from 'hono'
import type { PhotoStorage } from '../photos.ts'
import type { Store } from '../store.ts'
import { removeUnownedPhotoFile } from './photo-file-removal.ts'

function parseId(value: string): number | null {
  const id = Number(value)
  return Number.isSafeInteger(id) && id > 0 ? id : null
}

export function createItemPhotoRoutes(store: Store, photos: PhotoStorage) {
  return new Hono()
    .get('/items/:itemId/photos/:photoId/file', async (c) => {
      const itemId = parseId(c.req.param('itemId'))
      const photoId = parseId(c.req.param('photoId'))
      const fileName = itemId === null || photoId === null ? null : store.getItemPhotoFile(itemId, photoId)
      if (!fileName) return c.json({ error: 'not_found' as const, message: 'Фото вещи не найдено.' }, 404)
      const photo = await photos.read(fileName)
      return c.body(new Uint8Array(photo.data), 200, {
        'Content-Type': photo.mediaType,
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      })
    })
    .delete('/items/:itemId/photos/:photoId', async (c) => {
      const itemId = parseId(c.req.param('itemId'))
      const photoId = parseId(c.req.param('photoId'))
      const fileName = itemId === null || photoId === null ? null : store.deleteItemPhoto(itemId, photoId)
      if (!fileName) return c.json({ error: 'not_found' as const, message: 'Фото вещи не найдено.' }, 404)
      await removeUnownedPhotoFile(store, photos, fileName)
      return c.body(null, 204)
    })
}
