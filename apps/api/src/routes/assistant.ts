import { zValidator } from '@hono/zod-validator'
import { Hono } from 'hono'
import { z } from 'zod'
import { decideActionInput, pageQuery, sendMessageInput } from '@gde/contracts'
import type { ActionService } from '../assistant/actions.ts'
import type { AssistantRepository } from '../assistant/repository.ts'
import type { createAiAdmission } from '../llm/admission.ts'
import { recordAiRequest } from '../telemetry/metrics.ts'

type AiAdmission = ReturnType<typeof createAiAdmission>

export interface AssistantRouteDeps {
  enabled: boolean
  repository?: AssistantRepository
  actions?: ActionService
  admission?: AiAdmission
}

const disabled = { error: 'assistant_disabled' as const, message: 'AI-помощник сейчас отключён.' }
const invalid = { error: 'invalid_request' as const, message: 'Проверьте параметры запроса.' }
const notFound = { error: 'not_found' as const, message: 'Диалог, ход или изменение не найдены.' }

function parsePage(query: Record<string, string | undefined>) {
  const parsed = pageQuery.safeParse({ cursor: query.cursor, limit: query.limit === undefined ? undefined : Number(query.limit) })
  return parsed.success ? parsed.data : null
}

function parseId(value: string): string | null { return z.string().uuid().safeParse(value).success ? value : null }

export function createAssistantRoutes(deps: AssistantRouteDeps = { enabled: false }) {
  const api = new Hono()
  api.use('/assistant/*', async (c, next) => {
    if (!deps.enabled || !deps.repository || !deps.actions) return c.json(disabled, 503)
    await next()
  })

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
    const action = deps.actions!.get(conversationId, actionId)
    return action ? c.json(action) : c.json(notFound, 404)
  })
  api.post('/assistant/conversations/:id/actions/:actionId/decision', zValidator('json', decideActionInput, (result, c) => {
    if (!result.success) return c.json(invalid, 400)
  }), (c) => {
    const conversationId = parseId(c.req.param('id'))
    const actionId = parseId(c.req.param('actionId'))
    if (!conversationId || !actionId) return c.json(notFound, 404)
    const { decision } = c.req.valid('json')
    const action = deps.actions!.decide(conversationId, actionId, decision)
    return action ? c.json(action) : c.json(notFound, 404)
  })

  return api
}
