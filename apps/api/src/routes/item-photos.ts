import { bodyLimit } from 'hono/body-limit'
import { Hono } from 'hono'
import { detectImageType, MAX_PHOTO_BYTES, MAX_PHOTO_REQUEST_BYTES, type PhotoStorage } from '../photos.ts'
import type { Store } from '../store.ts'
import { removeUnownedPhotoFile } from './photo-file-removal.ts'

function parseId(value: string): number | null {
  const id = Number(value)
  return Number.isSafeInteger(id) && id > 0 ? id : null
}

export function createItemPhotoRoutes(store: Store, photos: PhotoStorage) {
  return new Hono()
    .post('/items/:itemId/photos', bodyLimit({
      maxSize: MAX_PHOTO_REQUEST_BYTES,
      onError: (c) => c.json({ error: 'too_large' as const, message: 'Файл превышает размер 10 МБ.' }, 413),
    }), async (c) => {
      const itemId = parseId(c.req.param('itemId'))
      if (itemId === null || !store.getItemPhotoFiles(itemId)) {
        return c.json({ error: 'not_found' as const, message: 'Вещь не найдена.' }, 404)
      }
      if (!c.req.header('content-type')?.toLowerCase().startsWith('multipart/form-data')) {
        return c.json({ error: 'invalid_request' as const, message: 'Выберите файл фотографии.' }, 400)
      }
      const file = (await c.req.formData()).get('file')
      if (!(file instanceof File)) return c.json({ error: 'invalid_request' as const, message: 'Выберите файл фотографии.' }, 400)
      if (file.size > MAX_PHOTO_BYTES) return c.json({ error: 'too_large' as const, message: 'Файл превышает размер 10 МБ.' }, 413)
      const bytes = new Uint8Array(await file.arrayBuffer())
      const mediaType = detectImageType(bytes)
      if (!mediaType) return c.json({ error: 'unsupported_image' as const, message: 'Поддерживаются только JPEG, PNG и WebP.' }, 415)
      const fileName = await photos.save(bytes, mediaType)
      try {
        const item = store.addItemPhoto(itemId, fileName)
        if (!item) {
          await photos.remove(fileName)
          return c.json({ error: 'not_found' as const, message: 'Вещь не найдена.' }, 404)
        }
        return c.json(item, 201)
      } catch (error) {
        await photos.remove(fileName)
        throw error
      }
    })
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
