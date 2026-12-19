import { createHash } from 'node:crypto'
import { zValidator } from '@hono/zod-validator'
import { Hono } from 'hono'
import { askInput } from '@gde/contracts'
import { getModelId } from '../llm/models.ts'
import type { Models } from '../llm/models.ts'
import { ASK_PROMPT_VERSION, filterMatches, findPlaces } from '../llm/ask.ts'
import { LlmError } from '../llm/errors.ts'
import type { createAiAdmission } from '../llm/admission.ts'
import type { Store } from '../store.ts'
import { recordAiRequest } from '../telemetry/metrics.ts'

const invalidRequest = {
  error: 'invalid_request' as const,
  message: 'Проверьте текст вопроса.',
}

type AiAdmission = ReturnType<typeof createAiAdmission>
const ASK_REQUEST_DEADLINE_MS = 45_000

export function createAskRoutes(store: Store, models: Models, admission?: AiAdmission) {
  return new Hono().post('/ask', zValidator('json', askInput, (result, c) => {
    if (!result.success) return c.json(invalidRequest, 400)
  }), async (c) => {
    const requestStarted = performance.now()
    const { question } = c.req.valid('json')
    const inventory = store.inventory()
    if (inventory.length === 0) {
      recordAiRequest('ask', 'success', (performance.now() - requestStarted) / 1000)
      return c.json({ matches: [] })
    }

    const quota = admission?.consumeRequest('owner')
    if (quota && !quota.allowed) {
      recordAiRequest('ask', 'rejected', (performance.now() - requestStarted) / 1000)
      c.header('Retry-After', String(Math.max(1, Math.ceil((Date.parse(quota.resetAt) - Date.now()) / 1000))))
      return c.json({ error: 'request_limit' as const, message: 'Лимит AI-запросов на сегодня исчерпан. Новые запросы будут доступны после 00:00 по Москве.', resetAt: quota.resetAt }, 429)
    }

    let outcome: 'success' | 'error' | 'rejected' = 'success'
    const requestSignal = AbortSignal.timeout(ASK_REQUEST_DEADLINE_MS)
    try {
      const cacheKey = createHash('sha256').update(JSON.stringify({
        version: ASK_PROMPT_VERSION,
        model: getModelId(models.text),
        economyModel: models.economy ? getModelId(models.economy) : null,
        question: question.normalize('NFKC').trim().toLocaleLowerCase('ru-RU'),
        inventory,
      })).digest('hex')
      const modelMatches = admission
        ? (await admission.getOrLoad(cacheKey, () => findPlaces(models.text, question, inventory, undefined, models.economy, requestSignal), requestSignal)).value
        : await findPlaces(models.text, question, inventory, undefined, models.economy, requestSignal)
      const currentMatches = filterMatches(modelMatches, store.inventory())
      const matches = currentMatches.flatMap((match) => {
        const place = store.getPlace(match.placeId)
        if (!place) return []
        const itemIds = new Set(match.itemIds)
        return [{
          place: { id: place.id, name: place.name, location: place.location },
          photoIds: place.photoIds,
          items: place.items.filter((item) => itemIds.has(item.id)),
          confidence: match.confidence,
        }]
      })
      return c.json({ matches })
    } catch (error) {
      if (requestSignal.aborted) {
        outcome = 'error'
        return c.json({ error: 'llm_timeout' as const, message: 'Поиск занял слишком много времени. Попробуйте ещё раз.' }, 504)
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
        return c.json({ error: 'llm_unavailable' as const, message: 'AI-поиск временно недоступен. Попробуйте позже.' }, 503)
      }
      return c.json({
        error: 'llm_failed' as const,
        message: 'Не удалось получить ответ модели. Попробуйте ещё раз.',
      }, 502)
    } finally {
      recordAiRequest('ask', outcome, (performance.now() - requestStarted) / 1000)
    }
  })
}
