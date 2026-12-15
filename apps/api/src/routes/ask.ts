import { zValidator } from '@hono/zod-validator'
import { Hono } from 'hono'
import { askInput } from '@gde/contracts'
import type { Models } from '../llm/models.ts'
import { filterMatches, findPlaces } from '../llm/ask.ts'
import { LlmError } from '../llm/errors.ts'
import type { Store } from '../store.ts'

const invalidRequest = {
  error: 'invalid_request' as const,
  message: 'Проверьте текст вопроса.',
}

export function createAskRoutes(store: Store, models: Models) {
  return new Hono().post('/ask', zValidator('json', askInput, (result, c) => {
    if (!result.success) return c.json(invalidRequest, 400)
  }), async (c) => {
    const { question } = c.req.valid('json')
    const inventory = store.inventory()
    if (inventory.length === 0) return c.json({ matches: [] })

    try {
      const modelMatches = await findPlaces(models.text, question, inventory)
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
