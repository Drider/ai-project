import { Hono, type Context } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { zValidator } from '@hono/zod-validator'
import { decideActionInput, photoItemActionInput, photoSearchRequestId, photoSearchSelection } from '@gde/contracts'
import type { createAiAdmission } from '../llm/admission.ts'
import { PhotoActionError, type PhotoActionService } from '../photo-search/actions.ts'
import { detectImageType, MAX_PHOTO_BYTES } from '../photos.ts'
import { PhotoSearchError, type createPhotoSearchService } from '../photo-search/service.ts'
import { modelErrorResponse, requestLimitResponse } from './ai-errors.ts'

const invalidUpload = { error: 'invalid_request' as const, message: 'Выберите от одного до трёх снимков для поиска.' }
const tooLarge = { error: 'too_large' as const, message: 'Файл превышает размер 10 МиБ.' }
const MAX_PHOTO_SEARCH_REQUEST_BYTES = MAX_PHOTO_BYTES * 3 + 100 * 1024

export function createPhotoSearchRoutes(service?: ReturnType<typeof createPhotoSearchService>, admission?: ReturnType<typeof createAiAdmission>, photoActions?: PhotoActionService) {
  if (!service) return new Hono()

  function errorResponse(c: Context, error: unknown) {
    if (!(error instanceof PhotoSearchError)) return modelErrorResponse(c, error, admission)
    if (error.code === 'request_limit' && error.resetAt) return requestLimitResponse(c, error.resetAt)
    const status = { invalid_request: 400, not_found: 404, idempotency_conflict: 409, photo_search_expired: 410, request_limit: 429, assistant_disabled: 503 } as const
    return c.json({ error: error.code, message: error.message }, status[error.code])
  }

  return new Hono()
    .use('/photo-searches', async (c, next) => { c.header('Cache-Control', 'no-store'); await next() })
    .use('/photo-searches/*', async (c, next) => { c.header('Cache-Control', 'no-store'); await next() })
    .use('/photo-item-actions/*', async (c, next) => { c.header('Cache-Control', 'no-store'); await next() })
    .post('/photo-searches', bodyLimit({
      maxSize: MAX_PHOTO_SEARCH_REQUEST_BYTES,
      onError: (c) => c.json(tooLarge, 413),
    }), async (c) => {
      if (!c.req.header('content-type')?.toLowerCase().startsWith('multipart/form-data')) return c.json(invalidUpload, 400)
      const form = await c.req.formData().catch(() => null)
      if (!form) return c.json(invalidUpload, 400)
      if ([...form.keys()].some((key) => !['clientRequestId', 'photos', 'question'].includes(key))) return c.json(invalidUpload, 400)
      const requestId = photoSearchRequestId.safeParse(form.get('clientRequestId'))
      const files = form.getAll('photos')
      const questionValue = form.get('question')
      const question = typeof questionValue === 'string' ? questionValue.trim() : ''
      if (!requestId.success || form.getAll('clientRequestId').length !== 1 || files.length < 1 || files.length > 3 || files.some((file) => !(file instanceof File)) || form.getAll('question').length > 1 || questionValue !== null && typeof questionValue !== 'string' || question.length > 500) {
        return c.json(invalidUpload, 400)
      }
      const input: { bytes: Uint8Array; mediaType: 'image/jpeg' | 'image/png' | 'image/webp' }[] = []
      for (const file of files as File[]) {
        if (file.size > MAX_PHOTO_BYTES) return c.json(tooLarge, 413)
        const bytes = new Uint8Array(await file.arrayBuffer())
        const mediaType = detectImageType(bytes)
        if (!mediaType) return c.json({ error: 'unsupported_image' as const, message: 'Поддерживаются только JPEG, PNG и WebP.' }, 415)
        input.push({ bytes, mediaType })
      }
      try { return c.json(await service.create(requestId.data, input, question || null, c.req.raw.signal)) }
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
    .post('/photo-searches/:id/continue', (c) => {
      try { return c.json(service.continueToConversation(c.req.param('id'))) }
      catch (error) { return errorResponse(c, error) }
    })
    .post('/photo-searches/:id/photo-actions', zValidator('json', photoItemActionInput, (result, c) => {
      if (!result.success) return c.json({ error: 'invalid_request' as const, message: 'Проверьте вещь, сведения и выбранные снимки.' }, 400)
    }), async (c) => {
      if (!photoActions) return c.json({ error: 'internal' as const, message: 'Предпросмотр недоступен.' }, 503)
      try { return c.json(await photoActions.preparePhotoAction(c.req.param('id'), c.req.valid('json'))) }
      catch (error) { return photoActionError(c, error) }
    })
    .get('/photo-item-actions/:actionId', (c) => {
      if (!photoActions) return c.json({ error: 'not_found' as const, message: 'Предпросмотр не найден.' }, 404)
      const action = photoActions.getPhotoAction(c.req.param('actionId'))
      return action ? c.json(action) : c.json({ error: 'not_found' as const, message: 'Предпросмотр не найден.' }, 404)
    })
    .post('/photo-item-actions/:actionId/decision', zValidator('json', decideActionInput, (result, c) => {
      if (!result.success) return c.json({ error: 'invalid_request' as const, message: 'Проверьте решение.' }, 400)
    }), async (c) => {
      if (!photoActions) return c.json({ error: 'not_found' as const, message: 'Предпросмотр не найден.' }, 404)
      try {
        const action = await photoActions.decidePhotoAction(c.req.param('actionId'), c.req.valid('json').decision)
        return action ? c.json(action) : c.json({ error: 'not_found' as const, message: 'Предпросмотр не найден.' }, 404)
      } catch (error) { return photoActionError(c, error) }
    })
}

function photoActionError(c: Context, error: unknown) {
  if (!(error instanceof PhotoActionError)) return c.json({ error: 'internal' as const, message: 'Не удалось подготовить изменение.' }, 500)
  const status = error.code === 'photo_search_expired' ? 410 : error.code === 'not_found' ? 404 : error.code === 'idempotency_conflict' || error.code === 'pending_confirmation' || error.code === 'conversation_busy' ? 409 : 400
  return c.json({ error: error.code, message: error.message }, status)
}
