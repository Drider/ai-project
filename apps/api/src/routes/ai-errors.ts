import type { Context } from 'hono'
import type { createAiAdmission } from '../llm/admission.ts'
import { LlmError } from '../llm/errors.ts'

type AiAdmission = ReturnType<typeof createAiAdmission>

function retryAfter(c: Context, resetAt: string) {
  c.header('Retry-After', String(Math.max(1, Math.ceil((Date.parse(resetAt) - Date.now()) / 1000))))
}

export function requestLimitResponse(c: Context, resetAt: string) {
  retryAfter(c, resetAt)
  return c.json({ error: 'request_limit' as const, message: 'Лимит AI-запросов на сегодня исчерпан. Новые запросы будут доступны после 00:00 по Москве.', resetAt }, 429)
}

export function modelErrorResponse(c: Context, error: unknown, admission?: AiAdmission, deadline?: AbortSignal) {
  if (deadline?.aborted) {
    return c.json({ error: 'llm_timeout' as const, message: 'Поиск занял слишком много времени. Попробуйте ещё раз.' }, 504)
  }
  if (!(error instanceof LlmError)) throw error
  switch (error.kind) {
    case 'timeout':
      return c.json({ error: 'llm_timeout' as const, message: 'Модель не ответила вовремя. Попробуйте ещё раз.' }, 504)
    case 'budget': {
      const resetAt = admission?.budgetStatus().resetAt
      if (resetAt) retryAfter(c, resetAt)
      return c.json({ error: 'ai_budget_exhausted' as const, message: 'Дневной бюджет AI исчерпан. Попробуйте после 00:00 по Москве.', ...(resetAt ? { resetAt } : {}) }, 503)
    }
    case 'busy':
      c.header('Retry-After', '5')
      return c.json({ error: 'ai_busy' as const, message: 'Сейчас много запросов. Попробуйте через несколько секунд.' }, 503)
    case 'unavailable':
      return c.json({ error: 'llm_unavailable' as const, message: 'AI-поиск временно недоступен. Попробуйте позже.' }, 503)
    case 'failed':
      return c.json({ error: 'llm_failed' as const, message: 'Не удалось получить ответ модели. Попробуйте ещё раз.' }, 502)
  }
}
