import { afterEach, expect, it, vi } from 'vitest'
import { createAssistantModel } from './assistant-model.ts'
import { findPlaces } from './ask.ts'
import { createModels } from './models.ts'
import { recognizeItems } from './recognize.ts'

const flash = 'deepseek/deepseek-v4.1-flash'
const config = {
  apiKey: 'test', baseURL: 'https://llm.example.invalid/v1',
  visionModel: flash, textModel: flash, assistantModel: flash, economyModel: 'mistralai/mistral-nemo',
}
const inventory = [{
  id: 1, name: 'Шкаф', location: 'Гараж', hint: null,
  items: [{ id: 1, name: 'Ключ', details: null, placeId: 1 }],
}]

afterEach(() => { vi.unstubAllGlobals() })

function captureRequests() {
  const requests: Record<string, unknown>[] = []
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body))
    requests.push(body)
    const content = body.response_format?.json_schema.schema.properties.items ? '{"items":[]}' : '{"matches":[]}'
    return Response.json({ choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }] })
  })
  return requests
}

it('sends none with strict schemas for recognition and main search only, including after an economy miss', async () => {
  const requests = captureRequests()
  const models = createModels({ ...config, visionReasoningEffort: 'none', textReasoningEffort: 'none' })
  await recognizeItems(models.vision, { placeName: 'Шкаф', hint: null, existingNames: [], photos: [] })
  await findPlaces(models.text, 'Где ключ?', inventory, undefined, models.economy)
  await createAssistantModel(models.assistant!, 'test').next([{ role: 'user', text: 'Привет' }], [], new AbortController().signal)
  expect(requests.map(r => r.model)).toEqual([flash, config.economyModel, flash, flash])
  for (const request of [requests[0], requests[2]]) {
    expect(request).toMatchObject({
      reasoning_effort: 'none', response_format: { type: 'json_schema', json_schema: { strict: true } },
    })
  }
  expect(requests[2]?.max_tokens).toBe(1024)
  expect(requests[1]).not.toHaveProperty('reasoning_effort')
  expect(requests[3]).not.toHaveProperty('reasoning_effort')
})

it('can change recognition independently and omit the search setting', async () => {
  const requests = captureRequests()
  const models = createModels({ ...config, visionReasoningEffort: 'low' })
  await recognizeItems(models.vision, { placeName: 'Шкаф', hint: null, existingNames: [], photos: [] })
  await findPlaces(models.text, 'Поиск', inventory)
  expect(requests[0]?.reasoning_effort).toBe('low')
  expect(requests[1]).not.toHaveProperty('reasoning_effort')
})
