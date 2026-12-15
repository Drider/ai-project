import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { serve } from '@hono/node-server'
import { createApp } from './app.ts'
import { openDatabase } from './db.ts'
import { readEnv } from './env.ts'
import { createModels } from './llm/models.ts'
import { createPhotoStorage } from './photos.ts'
import { createStore } from './store.ts'

const env = readEnv()
await mkdir(env.dataDir, { recursive: true })

const db = openDatabase(join(env.dataDir, 'inventory.sqlite'))
const photos = createPhotoStorage(join(env.dataDir, 'photos'))
const app = createApp({
  store: createStore(db),
  photos,
  models: createModels({
    baseURL: env.llmBaseURL,
    apiKey: env.llmApiKey,
    visionModel: env.llmVisionModel,
    textModel: env.llmTextModel,
  }),
  token: env.appAccessToken,
  corsOrigins: env.corsOrigins,
  gitSha: env.gitSha,
  photoWarningBytes: env.photoStorageWarningBytes,
})

const server = serve({ fetch: app.fetch, port: env.port }, (info) => {
  console.log(`API запущен на порту ${info.port}.`)
})

function shutdown() {
  server.close()
  db.close()
}

process.once('SIGINT', shutdown)
process.once('SIGTERM', shutdown)
