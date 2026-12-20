import { bodyLimit } from 'hono/body-limit'
import { Hono } from 'hono'
import { detectImageType, MAX_PHOTO_BYTES, MAX_PHOTO_REQUEST_BYTES } from '../photos.ts'
import type { PhotoStorage } from '../photos.ts'
import type { Store } from '../store.ts'
import { removeUnownedPhotoFile } from './photo-file-removal.ts'

function parseId(value: string): number | null {
  const id = Number(value)
  return Number.isSafeInteger(id) && id > 0 ? id : null
}

export function createPhotoRoutes(store: Store, photos: PhotoStorage) {
  return new Hono()
    .post('/places/:id/photos', bodyLimit({
      maxSize: MAX_PHOTO_REQUEST_BYTES,
      onError: (c) => c.json({ error: 'too_large' as const, message: 'Файл превышает размер 10 МБ.' }, 413),
    }), async (c) => {
      const placeId = parseId(c.req.param('id'))
      if (placeId === null || !store.getPlace(placeId)) {
        return c.json({ error: 'not_found' as const, message: 'Коробка не найдена.' }, 404)
      }

      if (!c.req.header('content-type')?.toLowerCase().startsWith('multipart/form-data')) {
        return c.json({ error: 'invalid_request' as const, message: 'Выберите файл фотографии.' }, 400)
      }

      const form = await c.req.formData()
      const file = form.get('file')
      if (!(file instanceof File)) {
        return c.json({ error: 'invalid_request' as const, message: 'Выберите файл фотографии.' }, 400)
      }
      if (file.size > MAX_PHOTO_BYTES) {
        return c.json({ error: 'too_large' as const, message: 'Файл превышает размер 10 МБ.' }, 413)
      }

      const bytes = new Uint8Array(await file.arrayBuffer())
      const mediaType = detectImageType(bytes)
      if (!mediaType) {
        return c.json({ error: 'unsupported_image' as const, message: 'Поддерживаются только JPEG, PNG и WebP.' }, 415)
      }

      const fileName = await photos.save(bytes, mediaType)
      let photoId: number | null
      try {
        photoId = store.addPhoto(placeId, fileName)
      } catch (error) {
        await photos.remove(fileName)
        throw error
      }
      if (photoId === null) {
        await photos.remove(fileName)
        return c.json({ error: 'not_found' as const, message: 'Коробка не найдена.' }, 404)
      }
      return c.json({ id: photoId }, 201)
    })
    .get('/photos/:id/file', async (c) => {
      const id = parseId(c.req.param('id'))
      const fileName = id === null ? null : store.getPhotoFile(id)
      if (!fileName) return c.json({ error: 'not_found' as const, message: 'Фото не найдено.' }, 404)
      const photo = await photos.read(fileName)
      const body = new Uint8Array(new ArrayBuffer(photo.data.byteLength))
      body.set(photo.data)
      return c.body(body, 200, {
        'Content-Type': photo.mediaType,
        'Cache-Control': 'private, max-age=31536000, immutable',
      })
    })
    .delete('/photos/:id', async (c) => {
      const id = parseId(c.req.param('id'))
      const fileName = id === null ? null : store.deletePhoto(id)
      if (!fileName) return c.json({ error: 'not_found' as const, message: 'Фото не найдено.' }, 404)
      await removeUnownedPhotoFile(store, photos, fileName)
      return c.body(null, 204)
    })
}
