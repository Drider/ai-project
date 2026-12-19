import { Hono, type Context } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { zValidator } from '@hono/zod-validator'
import { photoSearchRequestId, photoSearchSelection } from '@gde/contracts'
import type { createAiAdmission } from '../llm/admission.ts'
import { detectImageType, MAX_PHOTO_BYTES, MAX_PHOTO_REQUEST_BYTES } from '../photos.ts'
import { PhotoSearchError, type createPhotoSearchService } from '../photo-search/service.ts'
import { modelErrorResponse, requestLimitResponse } from './ai-errors.ts'

const invalidUpload = { error: 'invalid_request' as const, message: 'Выберите один снимок для поиска.' }
const tooLarge = { error: 'too_large' as const, message: 'Файл превышает размер 10 МиБ.' }

export function createPhotoSearchRoutes(service?: ReturnType<typeof createPhotoSearchService>, admission?: ReturnType<typeof createAiAdmission>) {
  if (!service) return new Hono()

  function errorResponse(c: Context, error: unknown) {
    if (!(error instanceof PhotoSearchError)) return modelErrorResponse(c, error, admission)
    if (error.code === 'request_limit' && error.resetAt) return requestLimitResponse(c, error.resetAt)
    const status = { invalid_request: 400, not_found: 404, idempotency_conflict: 409, photo_search_expired: 410, request_limit: 429 } as const
    return c.json({ error: error.code, message: error.message }, status[error.code])
  }

  return new Hono()
    .use('/photo-searches', async (c, next) => { c.header('Cache-Control', 'no-store'); await next() })
    .use('/photo-searches/*', async (c, next) => { c.header('Cache-Control', 'no-store'); await next() })
    .post('/photo-searches', bodyLimit({
      maxSize: MAX_PHOTO_REQUEST_BYTES,
      onError: (c) => c.json(tooLarge, 413),
    }), async (c) => {
      if (!c.req.header('content-type')?.toLowerCase().startsWith('multipart/form-data')) return c.json(invalidUpload, 400)
      const form = await c.req.formData().catch(() => null)
      if (!form) return c.json(invalidUpload, 400)
      if ([...form.keys()].some((key) => key !== 'clientRequestId' && key !== 'photos')) return c.json(invalidUpload, 400)
      const requestId = photoSearchRequestId.safeParse(form.get('clientRequestId'))
      const [file, ...others] = form.getAll('photos')
      if (!requestId.success || form.getAll('clientRequestId').length !== 1 || !(file instanceof File) || others.length) {
        return c.json(invalidUpload, 400)
      }
      if (file.size > MAX_PHOTO_BYTES) return c.json(tooLarge, 413)
      const bytes = new Uint8Array(await file.arrayBuffer())
      const mediaType = detectImageType(bytes)
      if (!mediaType) return c.json({ error: 'unsupported_image' as const, message: 'Поддерживаются только JPEG, PNG и WebP.' }, 415)
      try { return c.json(await service.create(requestId.data, bytes, mediaType)) }
      catch (error) { return errorResponse(c, error) }
    })
    .post('/photo-searches/:id/select', zValidator('json', photoSearchSelection, (result, c) => {
      if (!result.success) return c.json({ error: 'invalid_request' as const, message: 'Проверьте предмет и поисковую фразу.' }, 400)
    }), async (c) => {
      try { return c.json(await service.select(c.req.param('id'), c.req.valid('json'))) }
      catch (error) { return errorResponse(c, error) }
    })
    .get('/photo-searches/:id', (c) => {
      try { return c.json(service.get(c.req.param('id'))) }
      catch (error) { return errorResponse(c, error) }
    })
    .get('/photo-searches/:id/photos/:photoId', async (c) => {
      try {
        const photo = await service.readPhoto(c.req.param('id'), c.req.param('photoId'))
        return c.body(new Uint8Array(photo.data), 200, { 'Content-Type': photo.mediaType, 'X-Content-Type-Options': 'nosniff' })
      } catch (error) { return errorResponse(c, error) }
    })
}
