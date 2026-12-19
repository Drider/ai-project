import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { openDatabase } from '../db.ts'
import { createAiAdmission } from '../llm/admission.ts'
import { findPlaces } from '../llm/ask.ts'
import { createEmbeddingClient } from '../llm/embeddings.ts'
import { createModels } from '../llm/models.ts'
import { recognizeItems } from '../llm/recognize.ts'
import { configureTelemetrySink, createModelMetricsMiddleware, renderMetrics } from './metrics.ts'

const events: Record<string, unknown>[] = []
const provider = { baseURL: 'https://llm.example.invalid/v1', apiKey: 'test' }
const flash = 'deepseek/deepseek-v4.1-flash'

beforeEach(() => {
  vi.stubEnv('MONITORING_API_URL', undefined)
  events.length = 0
  configureTelemetrySink(event => events.push(event))
})

afterEach(() => {
  configureTelemetrySink(undefined)
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

it('reports Polza chat costs through the SDK to Observer and Prometheus without capturing raw data', async () => {
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    const vision = Boolean(JSON.parse(String(init.body)).response_format.json_schema.schema.properties.items)
    return Response.json({
      choices: [{ index: 0, message: { role: 'assistant', content: vision ? '{"items":[]}' : '{"matches":[]}' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 10, completion_tokens: 2, cost_rub: vision ? 0.05728368 : '0.01672578' },
    })
  })
  const models = createModels({ ...provider, visionModel: flash, textModel: flash })
  await recognizeItems(models.vision, { placeName: 'Шкаф', hint: null, existingNames: [], photos: [] })
  await findPlaces(models.text, 'Что в шкафу?', [{ id: 1, name: 'Шкаф', location: 'Гараж', hint: null, items: [] }])
  expect(events).toMatchObject([
    { operation: 'recognize', costRub: 0.05728368, costQuality: 'reported' },
    { operation: 'ask', costRub: 0.01672578, costQuality: 'reported' },
  ])
  expect(events[0]).not.toHaveProperty('rawResponse')
  expect(renderMetrics()).toContain(`gde_llm_cost_rub_total{model="${flash}",operation="ask"} 0.01672578`)
})

it.each([
  { usage: { cost_rub: 0 }, metadata: { costRub: 2 }, expected: 0 },
  { usage: {}, metadata: { costRub: '0.12' }, expected: 0.12 },
  { usage: { cost: 1 }, metadata: {}, expected: null },
  { usage: { cost_rub: -1 }, metadata: { costRub: ' ' }, expected: null },
  { usage: { cost_rub: 'Infinity' }, metadata: {}, expected: null },
])('uses only valid ruble charges from usage or provider metadata ($usage, $metadata)', async ({ usage, metadata, expected }) => {
  await createModelMetricsMiddleware('assistant').wrapGenerate({
    model: { modelId: 'test' }, params: {},
    doGenerate: async () => ({
      request: { body: { cost_rub: 9 } },
      response: { body: { usage, choices: [{ message: { cost_rub: 5 } }] } },
      providerMetadata: { openai: metadata },
    }),
  })
  expect(events[0]).toMatchObject({ costRub: expected, costQuality: expected === null ? 'unknown' : 'reported' })
})

it('records SDK finish usage for streamed replies', async () => {
  const finish = { type: 'finish', usage: { inputTokens: { total: 3 }, raw: { cost_rub: 0.02 } } }
  const result = await createModelMetricsMiddleware('assistant').wrapStream({
    model: { modelId: 'test' }, params: {},
    doStream: async () => ({ stream: new ReadableStream({ start(c) { c.enqueue(finish); c.close() } }) }),
  })
  for await (const part of result.stream) expect(part).toEqual(finish)
  expect(events).toMatchObject([{ inputTokens: 3, costRub: 0.02, costQuality: 'reported' }])
})

it.each([
  { second: 0.003, amount: 5000, quality: 'reported' },
  { second: undefined, amount: 125, quality: 'estimated' },
])('uses a batched embedding charge only if all responses have a cost ($quality)', async ({ second, amount, quality }) => {
  const db = openDatabase(':memory:')
  try {
    const admission = createAiAdmission(db)
    await admission.execute({
      operation: 'embedding', modelId: 'test', estimatedCostMicroRub: 10000,
      run: async () => ({ responses: [0.002, second].map(cost_rub => ({ body: { usage: { cost_rub } } })) }),
      estimateCost: () => 0.000125,
    })
    expect(admission.dailyAttempts()).toMatchObject([{ amountMicroRub: amount, costQuality: quality }])
  } finally { db.close() }
})

it('counts a billed embedding once across a cache hit in both Observer and the daily budget', async () => {
  vi.stubGlobal('fetch', async () => Response.json({
    data: [{ embedding: [1, 0] }], usage: { prompt_tokens: 2, cost_rub: 0.00000606 },
  }))
  const db = openDatabase(':memory:')
  try {
    const admission = createAiAdmission(db)
    const client = createEmbeddingClient({ ...provider, modelId: 'text-embedding-3-small', admission })
    const signal = new AbortController().signal
    await client.embed(['ключ'], signal)
    await client.embed(['ключ'], signal)
    expect(events).toMatchObject([{ operation: 'embedding', costRub: 0.00000606, costQuality: 'reported' }])
    expect(admission.dailyAttempts()).toMatchObject([{ attempts: 1, amountMicroRub: 7, costQuality: 'reported' }])
  } finally { db.close() }
})
