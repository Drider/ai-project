import { zValidator } from '@hono/zod-validator'
import { Hono } from 'hono'
import { askInput } from '@gde/contracts'
import { LlmError } from '../llm/errors.ts'
import type { createAiAdmission } from '../llm/admission.ts'
import type { createInventoryLookup } from '../llm/search-inventory.ts'
import type { Store } from '../store.ts'
import { recordAiRequest } from '../telemetry/metrics.ts'
import { modelErrorResponse, requestLimitResponse } from './ai-errors.ts'

const invalidRequest = {
  error: 'invalid_request' as const,
  message: 'Проверьте текст вопроса.',
}

type AiAdmission = ReturnType<typeof createAiAdmission>
const ASK_REQUEST_DEADLINE_MS = 45_000

export function createAskRoutes(store: Store, searchInventory: ReturnType<typeof createInventoryLookup>, admission?: AiAdmission) {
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
      return requestLimitResponse(c, quota.resetAt)
    }

    let outcome: 'success' | 'error' | 'rejected' = 'success'
    const requestSignal = AbortSignal.timeout(ASK_REQUEST_DEADLINE_MS)
    try {
      return c.json({ matches: await searchInventory(question, requestSignal, inventory) })
    } catch (error) {
      outcome = requestSignal.aborted || !(error instanceof LlmError) || error.kind === 'failed' || error.kind === 'timeout' ? 'error' : 'rejected'
      return modelErrorResponse(c, error, admission, requestSignal)
    } finally {
      recordAiRequest('ask', outcome, (performance.now() - requestStarted) / 1000)
    }
  })
}
