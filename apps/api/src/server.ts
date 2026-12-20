import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { serve } from '@hono/node-server'
import { createApp } from './app.ts'
import { openDatabase } from './db.ts'
import { readEnv } from './env.ts'
import { createModels } from './llm/models.ts'
import { createPhotoStorage } from './photos.ts'
import { createStore } from './store.ts'
import { createAssistantRepository } from './assistant/repository.ts'
import { createActionService } from './assistant/actions.ts'
import { createToolRegistry } from './assistant/tools.ts'
import { createAssistantRunner } from './assistant/runner.ts'
import { createAssistantWorker } from './assistant/worker.ts'
import { createAssistantModel, INVENTORY_ASSISTANT_SYSTEM_PROMPT } from './llm/assistant-model.ts'
import { createEmbeddingClient } from './llm/embeddings.ts'
import { createInventoryQueries } from './inventory/queries.ts'
import { createInventoryService } from './inventory/service.ts'
import { createRagIndexStore } from './rag/index-store.ts'
import { createInventorySearch } from './rag/search.ts'
import { createIndexer } from './rag/indexer.ts'
import { createTelemetryOutbox } from './telemetry/outbox.ts'
import { configureTelemetrySink } from './telemetry/metrics.ts'
import { createAiAdmission } from './llm/admission.ts'
import { createPhotoSearchRepository } from './photo-search/repository.ts'
import { createPhotoSearchCleanup } from './photo-search/cleanup.ts'
import { createPermanentPhotoCleanup } from './photo-cleanup.ts'
import { createPhotoSearchService } from './photo-search/service.ts'
import { createPhotoActionService } from './photo-search/actions.ts'
import { createInventoryLookup } from './llm/search-inventory.ts'

const env = readEnv()
await mkdir(env.dataDir, { recursive: true })

const db = openDatabase(join(env.dataDir, 'inventory.sqlite'))
const admission = createAiAdmission(db, {
  userRequestLimit: env.aiUserRequestLimit,
  dailyBudgetMicroRub: env.aiDailyBudgetRub * 1_000_000,
})
const telemetry = createTelemetryOutbox(join(env.dataDir, 'telemetry-outbox.sqlite'))
configureTelemetrySink((event) => telemetry.enqueue(event as {eventId:string}))
let flushing=false
let flushBackoffMs=1000
let nextFlushAt=0
const telemetryTimer=setInterval(()=>{
  if(flushing||Date.now()<nextFlushAt)return
  flushing=true
  void telemetry.flush().then((sent)=>{
    if(sent>0)console.info(`[telemetry] flushed=${sent} pending=${telemetry.size()}`)
    flushBackoffMs=1000;nextFlushAt=0
  }).catch((error)=>{
    const reason=error instanceof Error&&/^telemetry_ingest_\d{3}$/u.test(error.message)?error.message:error instanceof Error&&error.name==='TimeoutError'?'request_timeout':'delivery_failed'
    console.error(`[telemetry] flush_failed=${reason} pending=${telemetry.size()} retry_in_ms=${flushBackoffMs}`)
    nextFlushAt=Date.now()+flushBackoffMs;flushBackoffMs=Math.min(60000,flushBackoffMs*2)
  }).finally(()=>{flushing=false})
},1000)
const photos = createPhotoStorage(join(env.dataDir, 'photos'))
// Backups cover the permanent photos directory; quick searches have their own storage.
const temporaryPhotos = createPhotoStorage(join(env.dataDir, 'photo-search-files'))
const permanentPhotoCleanup = createPermanentPhotoCleanup(db, photos)
await permanentPhotoCleanup.run(true)
const photoSearchRepository = createPhotoSearchRepository(db)
const photoCleanup = createPhotoSearchCleanup(photoSearchRepository, temporaryPhotos)
function cleanTemporaryPhotos() {
  return photoCleanup.run().catch(() => console.warn('Не удалось очистить временные снимки поиска.'))
}
await cleanTemporaryPhotos()
function cleanPermanentPhotos() {
  return permanentPhotoCleanup.run().catch(() => console.warn('Не удалось очистить удалённые фотографии вещей.'))
}
const photoCleanupTimer = setInterval(() => { void cleanTemporaryPhotos(); void cleanPermanentPhotos() }, 60_000)
const index = createRagIndexStore(db)
const queries = createInventoryQueries(db)
const repository = createAssistantRepository(db, { now: () => new Date().toISOString() })
const inventory = createInventoryService(db, { onChanged: index.syncChanges })
const store = createStore(db, index.syncChanges)
index.syncAll()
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
const searchInventory = createInventoryLookup(store, models, admission)
const photoSearchService = createPhotoSearchService({
  repository: photoSearchRepository,
  photos: temporaryPhotos,
  store,
  models,
  searchInventory,
  admission,
  assistant: { enabled: env.assistantEnabled && !!env.embeddingModel, repository },
})
const photoActions = createPhotoActionService({
  db,
  inventory,
  searches: photoSearchRepository,
  sourcePhotos: temporaryPhotos,
  itemPhotos: photos,
  assistantRepository: repository,
  clock: { now: () => new Date().toISOString() },
})
let assistantWorker: ReturnType<typeof createAssistantWorker> | null = null
let assistantDependencies = { enabled: false as boolean, repository, actions: createActionService({ db, inventory, repository, clock: { now: () => new Date().toISOString() } }) }

if (env.assistantEnabled && env.embeddingModel) {
  index.startGeneration(env.embeddingModel)
  const embeddings = createEmbeddingClient({ baseURL: env.embeddingBaseURL, apiKey: env.embeddingApiKey, modelId: env.embeddingModel, admission })
  const search = createInventorySearch({ db, index, embeddings, queries })
  const actions = assistantDependencies.actions
  const tools = createToolRegistry({ queries, search, actions, repository })
  const runner = createAssistantRunner({ repository, tools, model: createAssistantModel(models.assistant ?? models.text, INVENTORY_ASSISTANT_SYSTEM_PROMPT), modelId: env.assistantModel, photoSearch: photoSearchService, clock: { now: () => new Date().toISOString(), monotonic: () => performance.now() } })
  const indexer = createIndexer({ index, embeddings, clock: { now: () => new Date().toISOString() } })
  assistantWorker = createAssistantWorker({ repository, runner, indexer })
  assistantDependencies = { enabled: true, repository, actions }
}

const app = createApp({
  store,
  photos,
  models,
  token: env.appAccessToken,
  corsOrigins: env.corsOrigins,
  gitSha: env.gitSha,
  photoWarningBytes: env.photoStorageWarningBytes,
  photoSearch: { repository: photoSearchRepository, photos: temporaryPhotos, cleanup: photoCleanup },
  photoSearchService,
  photoActions,
  searchInventory,
  assistant: { ...assistantDependencies, admission },
  admission,
})

assistantWorker?.start()

const server = serve({ fetch: app.fetch, port: env.port }, (info) => {
  console.log(`API запущен на порту ${info.port}.`)
})

let shutdownPromise: Promise<void> | null = null
function shutdown() {
  if (shutdownPromise) return shutdownPromise
  shutdownPromise = (async () => {
    const serverClosed = new Promise<void>((resolve) => server.close(() => resolve()))
    await assistantWorker?.stop()
    clearInterval(telemetryTimer)
    clearInterval(photoCleanupTimer)
    await telemetry.flush().catch(()=>0)
    telemetry.close()
    await serverClosed
    await cleanTemporaryPhotos()
    await cleanPermanentPhotos()
    db.close()
  })()
  return shutdownPromise
}

process.once('SIGINT', () => { void shutdown() })
process.once('SIGTERM', () => { void shutdown() })
