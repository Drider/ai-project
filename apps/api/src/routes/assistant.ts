import { zValidator } from '@hono/zod-validator'
import { Hono } from 'hono'
import { z } from 'zod'
import { assistantPhotoItemActionInput, assistantPhotoMessageRequestId, assistantPhotoSelectionInput, decideActionInput, pageQuery, sendMessageInput } from '@gde/contracts'
import type { ActionService } from '../assistant/actions.ts'
import type { AssistantRepository } from '../assistant/repository.ts'
import type { createAiAdmission } from '../llm/admission.ts'
import { recordAiRequest } from '../telemetry/metrics.ts'
import type { PhotoStorage } from '../photos.ts'
import { bodyLimit } from 'hono/body-limit'
import { detectImageType, MAX_PHOTO_BYTES } from '../photos.ts'
import { PhotoSearchError, type createPhotoSearchService } from '../photo-search/service.ts'
import { PhotoActionError, type PhotoActionService } from '../photo-search/actions.ts'

type AiAdmission = ReturnType<typeof createAiAdmission>

export interface AssistantRouteDeps {
  enabled: boolean
  repository?: AssistantRepository
  actions?: ActionService
  admission?: AiAdmission
  photos?: PhotoStorage
  photoSearch?: ReturnType<typeof createPhotoSearchService>
  photoActions?: PhotoActionService
  cleanupConversationPhotos?: () => Promise<void>
}

const disabled = { error: 'assistant_disabled' as const, message: 'AI-помощник сейчас отключён.' }
const invalid = { error: 'invalid_request' as const, message: 'Проверьте параметры запроса.' }
const notFound = { error: 'not_found' as const, message: 'Диалог, ход или изменение не найдены.' }
const photoUploadError = { error: 'invalid_request' as const, message: 'Выберите от одного до трёх снимков и проверьте текст сообщения.' }
const maxPhotoMessageBytes = MAX_PHOTO_BYTES * 3 + 100 * 1024

function parsePage(query: Record<string, string | undefined>) {
  const parsed = pageQuery.safeParse({ cursor: query.cursor, limit: query.limit === undefined ? undefined : Number(query.limit) })
  return parsed.success ? parsed.data : null
}

function parseId(value: string): string | null { return z.string().uuid().safeParse(value).success ? value : null }

export function createAssistantRoutes(deps: AssistantRouteDeps = { enabled: false }) {
  const api = new Hono()
  api.use('/assistant/*', async (c, next) => {
    if (c.req.path.endsWith('/assistant/status')) return next()
    if (!deps.enabled || !deps.repository || !deps.actions) return c.json(disabled, 503)
    await next()
  })

  api.get('/assistant/status', (c) => c.json({ enabled: !!deps.enabled && !!deps.repository && !!deps.actions }))
  api.post('/assistant/conversations', (c) => c.json(deps.repository!.createConversation(), 201))
  api.get('/assistant/conversations', (c) => {
    const page = parsePage(c.req.query())
    if (!page) return c.json(invalid, 400)
    return c.json(deps.repository!.listConversations(page))
  })
  api.get('/assistant/conversations/:id', (c) => {
    const id = parseId(c.req.param('id'))
    if (!id) return c.json(notFound, 404)
    const query = c.req.query()
    if (query.cursor !== undefined && query.afterSequence !== undefined) return c.json(invalid, 400)
    const page = parsePage({ cursor: query.cursor, limit: query.limit })
    if (!page) return c.json(invalid, 400)
    let afterSequence: number | undefined
    if (query.afterSequence !== undefined) {
      afterSequence = Number(query.afterSequence)
      if (!Number.isSafeInteger(afterSequence) || afterSequence < 0) return c.json(invalid, 400)
    }
    try {
      const result = deps.repository!.getConversation(id, { ...page, ...(afterSequence === undefined ? {} : { afterSequence }) })
      return result ? c.json(result) : c.json(notFound, 404)
    } catch { return c.json(invalid, 400) }
  })
  api.get('/assistant/conversations/:id/photos/:photoId', async (c) => {
    c.header('Cache-Control', 'no-store')
    const conversationId = parseId(c.req.param('id'))
    const photoId = z.string().uuid().safeParse(c.req.param('photoId'))
    if (!conversationId || !photoId.success || !deps.photos) return c.json(notFound, 404)
    const fileName = deps.repository!.getConversationPhotoFileName(conversationId, photoId.data)
    if (!fileName) return c.json(notFound, 404)
    try {
      const photo = await deps.photos.read(fileName)
      return c.body(new Uint8Array(photo.data), 200, { 'Content-Type': photo.mediaType, 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store' })
    } catch { return c.json(notFound, 404) }
  })
  api.delete('/assistant/conversations/:id', async (c) => {
    const id = parseId(c.req.param('id'))
    if (!id) return c.json(notFound, 404)
    const result = deps.repository!.deleteConversation(id)
    if (result === 'not_found') return c.json(notFound, 404)
    if (result === 'busy') return c.json({ error: 'conversation_busy' as const, message: 'Дождитесь завершения активного запроса, затем удалите диалог.' }, 409)
    if (result === 'pending_confirmation') return c.json({ error: 'pending_confirmation' as const, message: 'Сначала подтвердите или отклоните подготовленное изменение.' }, 409)
    try { await deps.cleanupConversationPhotos?.() } catch { console.warn('Не удалось сразу очистить вложения удалённого диалога.') }
    return c.body(null, 204)
  })
  api.post('/assistant/conversations/:id/messages', zValidator('json', sendMessageInput, (result, c) => {
    if (!result.success) return c.json(invalid, 400)
  }), (c) => {
    const requestStarted = performance.now()
    const id = parseId(c.req.param('id'))
    if (!id) return c.json(notFound, 404)
    try {
      const result = deps.repository!.enqueueMessage(id, c.req.valid('json'), deps.admission
        ? () => deps.admission!.consumeRequest('owner')
        : undefined)
      recordAiRequest('assistant', result.kind === 'accepted' ? 'success' : result.kind === 'replayed' ? 'replayed' : 'rejected', (performance.now() - requestStarted) / 1000)
      if (result.kind === 'accepted') return c.json(result.turn, 202)
      if (result.kind === 'replayed') return c.json(result.turn, 200)
      if (result.kind !== 'blocked') return c.json({ error: 'assistant_failed' as const, message: 'Не удалось принять запрос.' }, 500)
      if (result.code === 'request_limit') {
        const resetAt = result.resetAt
        if (resetAt) c.header('Retry-After', String(Math.max(1, Math.ceil((Date.parse(resetAt) - Date.now()) / 1000))))
        return c.json({ error: result.code, message: 'Лимит AI-запросов на сегодня исчерпан. Новые запросы будут доступны после 00:00 по Москве.', ...(resetAt ? { resetAt } : {}) }, 429)
      }
      if (result.code === 'queue_full') {
        c.header('Retry-After', '5')
        return c.json({ error: 'ai_busy' as const, message: 'Очередь помощника заполнена. Попробуйте через несколько секунд.' }, 503)
      }
      return c.json({ error: result.code, message: result.code === 'pending_confirmation' ? 'Сначала подтвердите или отклоните подготовленное изменение.' : 'Сейчас запрос нельзя принять.' , ...(result.action ? { action: result.action } : {}) }, 409)
    } catch { return c.json(notFound, 404) }
  })
  api.post('/assistant/conversations/:id/photo-messages', bodyLimit({
    maxSize: maxPhotoMessageBytes,
    onError: (c) => c.json({ error: 'too_large' as const, message: 'Файл превышает размер 10 МиБ.' }, 413),
  }), async (c) => {
    const conversationId = parseId(c.req.param('id'))
    if (!conversationId) return c.json(notFound, 404)
    if (!deps.photoSearch || !c.req.header('content-type')?.toLowerCase().startsWith('multipart/form-data')) return c.json(photoUploadError, 400)
    const form = await c.req.formData().catch(() => null)
    if (!form || [...form.keys()].some((key) => !['clientRequestId', 'photos', 'text'].includes(key))) return c.json(photoUploadError, 400)
    const requestId = assistantPhotoMessageRequestId.safeParse(form.get('clientRequestId'))
    const files = form.getAll('photos')
    const textValue = form.get('text')
    const text = typeof textValue === 'string' ? textValue.trim() : ''
    if (!requestId.success || form.getAll('clientRequestId').length !== 1 || files.length < 1 || files.length > 3 || files.some((file) => !(file instanceof File))
      || form.getAll('text').length > 1 || textValue !== null && typeof textValue !== 'string' || text.length > 2000) return c.json(photoUploadError, 400)
    const input: { bytes: Uint8Array; mediaType: 'image/jpeg' | 'image/png' | 'image/webp' }[] = []
    for (const file of files as File[]) {
      if (file.size > MAX_PHOTO_BYTES) return c.json({ error: 'too_large' as const, message: 'Файл превышает размер 10 МиБ.' }, 413)
      const bytes = new Uint8Array(await file.arrayBuffer())
      const mediaType = detectImageType(bytes)
      if (!mediaType) return c.json({ error: 'unsupported_image' as const, message: 'Поддерживаются только JPEG, PNG и WebP.' }, 415)
      input.push({ bytes, mediaType })
    }
    const started = performance.now()
    try {
      const result = await deps.photoSearch.enqueueAssistantPhotoMessage(conversationId, { clientRequestId: requestId.data, text, photos: input }, deps.admission
        ? () => deps.admission!.consumeRequest('owner')
        : undefined)
      recordAiRequest('assistant', result.kind === 'accepted' ? 'success' : result.kind === 'replayed' ? 'replayed' : 'rejected', (performance.now() - started) / 1000)
      if (result.kind === 'accepted') return c.json(result.turn, 202)
      if (result.kind === 'replayed') return c.json(result.turn, 200)
      if (result.code === 'request_limit') {
        if (result.resetAt) c.header('Retry-After', String(Math.max(1, Math.ceil((Date.parse(result.resetAt) - Date.now()) / 1000))))
        return c.json({ error: 'request_limit', message: 'Лимит AI-запросов на сегодня исчерпан.', ...(result.resetAt ? { resetAt: result.resetAt } : {}) }, 429)
      }
      if (result.code === 'queue_full') { c.header('Retry-After', '5'); return c.json({ error: 'ai_busy', message: 'Очередь помощника заполнена. Попробуйте через несколько секунд.' }, 503) }
      return c.json({ error: result.code, message: result.code === 'pending_confirmation' ? 'Сначала подтвердите или отклоните подготовленное изменение.' : 'Сейчас запрос нельзя принять.' }, 409)
    } catch (error) {
      if (error instanceof PhotoSearchError) {
        const status = error.code === 'assistant_disabled' ? 503 : error.code === 'not_found' ? 404 : error.code === 'idempotency_conflict' ? 409 : 400
        return c.json({ error: error.code, message: error.message }, status)
      }
      return c.json({ error: 'assistant_failed' as const, message: 'Не удалось принять сообщение с фото.' }, 500)
    }
  })
  api.post('/assistant/conversations/:id/turns/:turnId/photo-selection', zValidator('json', assistantPhotoSelectionInput, (result, c) => {
    if (!result.success) return c.json({ error: 'invalid_request' as const, message: 'Проверьте выбранный предмет.' }, 400)
  }), (c) => {
    const conversationId = parseId(c.req.param('id'))
    const sourceTurnId = parseId(c.req.param('turnId'))
    if (!conversationId || !sourceTurnId) return c.json(notFound, 404)
    const result = deps.repository!.enqueuePhotoSelection(conversationId, sourceTurnId, c.req.valid('json'), deps.admission
      ? () => deps.admission!.consumeRequest('owner')
      : undefined)
    if (result.kind === 'invalid_selection') return c.json(notFound, 404)
    if (result.kind === 'accepted') return c.json(result.turn, 202)
    if (result.kind === 'replayed') return c.json(result.turn, 200)
    if (result.code === 'request_limit') {
      if (result.resetAt) c.header('Retry-After', String(Math.max(1, Math.ceil((Date.parse(result.resetAt) - Date.now()) / 1000))))
      return c.json({ error: 'request_limit', message: 'Лимит AI-запросов на сегодня исчерпан.', ...(result.resetAt ? { resetAt: result.resetAt } : {}) }, 429)
    }
    if (result.code === 'queue_full') { c.header('Retry-After', '5'); return c.json({ error: 'ai_busy', message: 'Очередь помощника заполнена. Попробуйте через несколько секунд.' }, 503) }
    return c.json({ error: result.code, message: result.code === 'pending_confirmation' ? 'Сначала подтвердите или отклоните подготовленное изменение.' : 'Сейчас запрос нельзя принять.' }, 409)
  })
  api.get('/assistant/conversations/:id/turns/:turnId', (c) => {
    const conversationId = parseId(c.req.param('id'))
    const turnId = parseId(c.req.param('turnId'))
    if (!conversationId || !turnId) return c.json(notFound, 404)
    const turn = deps.repository!.getTurn(turnId)
    return turn?.conversationId === conversationId ? c.json(turn) : c.json(notFound, 404)
  })
  api.get('/assistant/conversations/:id/actions/:actionId', (c) => {
    const conversationId = parseId(c.req.param('id'))
    const actionId = parseId(c.req.param('actionId'))
    if (!conversationId || !actionId) return c.json(notFound, 404)
    const action = deps.actions!.get(conversationId, actionId) ?? deps.photoActions?.getPhotoAction(actionId, conversationId)
    return action ? c.json(action) : c.json(notFound, 404)
  })
  api.post('/assistant/conversations/:id/actions/:actionId/decision', zValidator('json', decideActionInput, (result, c) => {
    if (!result.success) return c.json(invalid, 400)
  }), async (c) => {
    const conversationId = parseId(c.req.param('id'))
    const actionId = parseId(c.req.param('actionId'))
    if (!conversationId || !actionId) return c.json(notFound, 404)
    const { decision } = c.req.valid('json')
    const action = deps.actions!.decide(conversationId, actionId, decision) ?? await deps.photoActions?.decidePhotoAction(actionId, decision, conversationId)
    return action ? c.json(action) : c.json(notFound, 404)
  })

  api.post('/assistant/conversations/:id/photo-actions', zValidator('json', assistantPhotoItemActionInput, (result, c) => {
    if (!result.success) return c.json(invalid, 400)
  }), async (c) => {
    const conversationId = parseId(c.req.param('id'))
    if (!conversationId || !deps.photoActions) return c.json(notFound, 404)
    const { searchId, ...input } = c.req.valid('json')
    try { return c.json(await deps.photoActions.preparePhotoAction(searchId, input, conversationId)) }
    catch (error) { return photoActionError(c, error) }
  })
  api.get('/assistant/conversations/:id/photo-actions/:actionId', (c) => {
    const conversationId = parseId(c.req.param('id'))
    const actionId = parseId(c.req.param('actionId'))
    if (!conversationId || !actionId || !deps.photoActions) return c.json(notFound, 404)
    const action = deps.photoActions.getPhotoAction(actionId, conversationId)
    return action ? c.json(action) : c.json(notFound, 404)
  })
  api.post('/assistant/conversations/:id/photo-actions/:actionId/decision', zValidator('json', decideActionInput, (result, c) => {
    if (!result.success) return c.json(invalid, 400)
  }), async (c) => {
    const conversationId = parseId(c.req.param('id'))
    const actionId = parseId(c.req.param('actionId'))
    if (!conversationId || !actionId || !deps.photoActions) return c.json(notFound, 404)
    try {
      const action = await deps.photoActions.decidePhotoAction(actionId, c.req.valid('json').decision, conversationId)
      return action ? c.json(action) : c.json(notFound, 404)
    } catch (error) { return photoActionError(c, error) }
  })

  return api
}

function photoActionError(c: import('hono').Context, error: unknown) {
  if (!(error instanceof PhotoActionError)) return c.json({ error: 'internal' as const, message: 'Не удалось подготовить изменение.' }, 500)
  const status = error.code === 'photo_search_expired' ? 410 : error.code === 'not_found' ? 404 : error.code === 'idempotency_conflict' || error.code === 'pending_confirmation' || error.code === 'conversation_busy' ? 409 : 400
  return c.json({ error: error.code, message: error.message }, status)
}
