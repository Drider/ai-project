import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { rm } from 'node:fs/promises'
import { createApp } from '../src/app.ts'
import { createAiAdmission } from '../src/llm/admission.ts'
import { createModels } from '../src/llm/models.ts'
import { readEnv } from '../src/env.ts'
import { createPhotoStorage } from '../src/photos.ts'
import { createStore } from '../src/store.ts'
import { openDatabase } from '../src/db.ts'
import { configureTelemetrySink } from '../src/telemetry/metrics.ts'

const env = readEnv()
if (new URL(env.llmBaseURL).hostname !== 'polza.ai') throw new Error('Для реального контрольного прогона укажите LLM_BASE_URL=https://polza.ai/api/v1.')
delete process.env.MONITORING_API_URL
delete process.env.MONITORING_API_TOKEN
delete process.env.MONITORING_INGEST_TOKEN
delete process.env.MONITORING_READ_TOKEN
configureTelemetrySink(() => undefined)

const db = openDatabase(':memory:')
const admission = createAiAdmission(db, {
  userRequestLimit: env.aiUserRequestLimit,
  dailyBudgetMicroRub: env.aiDailyBudgetRub * 1_000_000,
})
const photosDir = join(tmpdir(), `gde-llm-bench-${randomUUID()}`)
const photos = createPhotoStorage(photosDir)
const store = createStore(db)
const models = createModels({
  baseURL: env.llmBaseURL,
  apiKey: env.llmApiKey,
  visionModel: env.llmVisionModel,
  textModel: env.llmTextModel,
  visionReasoningEffort: env.visionReasoningEffort,
  textReasoningEffort: env.textReasoningEffort,
  assistantModel: env.assistantModel,
  economyModel: env.economyModel,
}, admission)
const app = createApp({ store, photos, models, token: env.appAccessToken, corsOrigins: [], gitSha: env.gitSha, photoWarningBytes: env.photoStorageWarningBytes, assistant: { enabled: false }, admission })

const place = store.createPlace({ name: 'Тестовая мастерская', location: 'стеллаж 1', hint: 'радиоуправляемая модель' })
store.addItems(place.id, [
  { name: 'Шестерня 18T', details: 'для радиоуправляемой машины' },
  { name: 'Провод USB-C', details: null },
  { name: 'Фонарь', details: 'аккумуляторный' },
])

const token = env.appAccessToken
const results: Array<{ scenario: string; status: number; durationMs: number }> = []
async function ask(scenario: string, question: string) {
  const started = performance.now()
  const response = await app.request('/api/ask', {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ question }),
  })
  await response.arrayBuffer()
  results.push({ scenario, status: response.status, durationMs: Math.round(performance.now() - started) })
}

try {
  const startedAt = new Date().toISOString()
  const profile = process.env.BENCH_PROFILE ?? 'all'
  if (profile === 'primary-only') {
    await ask('semantic_primary', 'Где находятся детали для радиоуправляемой машины?')
  } else if (profile === 'exact-primary-only') {
    await ask('simple_exact_primary', 'Где Шестерня 18T?')
  } else {
    await ask('simple_exact_cold', 'Где Шестерня 18T?')
    await ask('simple_exact_cached', 'Где Шестерня 18T?')
    await ask('semantic_primary', 'Где находятся детали для радиоуправляемой машины?')
  }
  const attempts = db.prepare(`SELECT model, operation, attempt, amount_micro_rub, cost_quality, input_tokens, output_tokens,
      outcome, error_code, created_at FROM ai_attempts ORDER BY created_at, attempt`).all()
  process.stdout.write(`${JSON.stringify({
    startedAt,
    finishedAt: new Date().toISOString(),
    source: 'local-in-memory-api; real Polza.ai requests; no production data written',
    profile,
    models: { primary: env.llmTextModel, economy: env.economyModel },
    results,
    attempts,
    cache: admission.status(),
    budget: admission.budgetStatus(),
  }, null, 2)}\n`)
} finally {
  db.close()
  await rm(photosDir, { recursive: true, force: true })
}
