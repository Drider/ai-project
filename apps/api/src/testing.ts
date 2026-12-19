import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createApp } from './app.ts'
import type { AppDeps } from './app.ts'
import { openDatabase } from './db.ts'
import { createModels } from './llm/models.ts'
import { createPhotoStorage } from './photos.ts'
import { createStore } from './store.ts'
import { createAiAdmission } from './llm/admission.ts'

const testToken = 'gde-test-token-123456789012345678901234'

export function createTestApp(overrides: Partial<AppDeps> = {}) {
  const db = openDatabase(':memory:')
  const admission = overrides.admission ?? createAiAdmission(db)
  const store = overrides.store ?? createStore(db)
  const photos = overrides.photos ?? createPhotoStorage(join(tmpdir(), `gde-api-test-${randomUUID()}`))
  const models = overrides.models ?? createModels({
    baseURL: 'https://llm.example.invalid/v1',
    apiKey: 'test-key-not-used',
    visionModel: 'test-vision',
    textModel: 'test-text',
  })

  return createApp({
    store,
    photos,
    models,
    token: testToken,
    corsOrigins: ['https://localhost'],
    gitSha: 'test-sha',
    photoWarningBytes: 8_589_934_592,
    admission,
    assistant: { enabled: false, ...(overrides.assistant ?? {}), admission: overrides.assistant?.admission ?? admission },
    ...overrides,
  })
}
