import { cors } from 'hono/cors'
import { bearerAuth } from 'hono/bearer-auth'
import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import type { Models } from './llm/models.ts'
import type { PhotoStorage } from './photos.ts'
import { createItemRoutes } from './routes/items.ts'
import { createPhotoRoutes } from './routes/photos.ts'
import { createItemPhotoRoutes } from './routes/item-photos.ts'
import { createPlaceRoutes } from './routes/places.ts'
import { createAskRoutes } from './routes/ask.ts'
import { createStorageRoutes } from './routes/storage.ts'
import type { Store } from './store.ts'
import { createAssistantRoutes, type AssistantRouteDeps } from './routes/assistant.ts'
import { renderMetrics } from './telemetry/metrics.ts'
import type { createAiAdmission } from './llm/admission.ts'
import { createInventoryLookup } from './llm/search-inventory.ts'
import type { PhotoSearchRepository } from './photo-search/repository.ts'
import { createPhotoSearchService } from './photo-search/service.ts'
import type { createPhotoSearchService as PhotoSearchServiceFactory } from './photo-search/service.ts'
import { createPhotoSearchRoutes } from './routes/photo-search.ts'
import { createAppearanceRoutes } from './routes/appearance.ts'
import type { PhotoActionService } from './photo-search/actions.ts'

type AiAdmission = ReturnType<typeof createAiAdmission>

export interface AppDeps {
  store: Store
  photos: PhotoStorage
  models: Models
  token: string
  corsOrigins: string[]
  gitSha: string
  photoWarningBytes: number
  assistant?: AssistantRouteDeps
  admission?: AiAdmission
  searchInventory?: ReturnType<typeof createInventoryLookup>
  photoSearch?: { repository: PhotoSearchRepository; photos: PhotoStorage; cleanup?: { run(): Promise<void> }; now?: () => number }
  photoSearchService?: ReturnType<typeof PhotoSearchServiceFactory>
  photoActions?: PhotoActionService
}

export function createApp(deps: AppDeps) {
  const unauthorized = {
    error: 'unauthorized' as const,
    message: 'Токен доступа неверен или отсутствует.',
  }
  const searchInventory = deps.searchInventory ?? createInventoryLookup(deps.store, deps.models, deps.admission)
  const photoSearch = deps.photoSearchService ?? (deps.photoSearch && createPhotoSearchService({
    ...deps.photoSearch, store: deps.store, models: deps.models, admission: deps.admission, searchInventory,
    assistant: { enabled: !!deps.assistant?.enabled, repository: deps.assistant?.repository },
  }))
  const api = new Hono()
    .get('/health', (c) => c.json({ status: 'ok' as const, sha: deps.gitSha }))
    .use('*', bearerAuth({
      token: deps.token,
      noAuthenticationHeader: { message: unauthorized },
      invalidAuthenticationHeader: { message: unauthorized },
      invalidToken: { message: unauthorized },
    }))
    .route('/', createPlaceRoutes(deps.store, deps.photos, deps.models, deps.admission))
    .route('/', createItemRoutes(deps.store, deps.photos))
    .route('/', createItemPhotoRoutes(deps.store, deps.photos))
    .route('/', createPhotoRoutes(deps.store, deps.photos))
    .route('/', createStorageRoutes(deps.photos, deps.photoWarningBytes, deps.photoSearch?.photos))
    .route('/', createAppearanceRoutes(deps.store))
    .route('/', createAskRoutes(deps.store, searchInventory, deps.admission))
    .route('/', createAssistantRoutes({
      ...deps.assistant,
      enabled: deps.assistant?.enabled ?? false,
      photos: deps.photoSearch?.photos,
      photoSearch,
      photoActions: deps.photoActions,
      cleanupConversationPhotos: deps.photoSearch?.cleanup ? () => deps.photoSearch!.cleanup!.run() : undefined,
    }))
    .route('/', createPhotoSearchRoutes(photoSearch, deps.admission, deps.photoActions))

  return new Hono()
    .get('/metrics', (c) => {
      const admission = deps.admission
      const status = admission?.status()
      const budget = admission?.budgetStatus()
      const attempts = admission?.dailyAttempts()
      const extra = status && budget && attempts ? [
        '# HELP gde_ai_budget_spent_rub Daily model cost charged or reserved in rubles.',
        '# TYPE gde_ai_budget_spent_rub gauge',
        `gde_ai_budget_spent_rub ${(budget.spentMicroRub / 1_000_000).toFixed(6)}`,
        '# HELP gde_ai_budget_remaining_rub Daily model budget remaining in rubles.',
        '# TYPE gde_ai_budget_remaining_rub gauge',
        `gde_ai_budget_remaining_rub ${(budget.remainingMicroRub / 1_000_000).toFixed(6)}`,
        '# HELP gde_ai_model_active Active provider attempts.',
        '# TYPE gde_ai_model_active gauge',
        `gde_ai_model_active ${status.active}`,
        '# HELP gde_ai_model_queued Provider attempts waiting for a slot.',
        '# TYPE gde_ai_model_queued gauge',
        `gde_ai_model_queued ${status.pending}`,
        '# HELP gde_ai_cache_hits_total Reused model results and coalesced cache misses.',
        '# TYPE gde_ai_cache_hits_total counter',
        `gde_ai_cache_hits_total ${status.cacheHits}`,
        '# HELP gde_ai_cache_misses_total Cache loads that called a model.',
        '# TYPE gde_ai_cache_misses_total counter',
        `gde_ai_cache_misses_total ${status.cacheMisses}`,
        '# HELP gde_ai_model_attempts_today Provider attempts by outcome and tariff quality for the current Moscow day.',
        '# TYPE gde_ai_model_attempts_today gauge',
        ...attempts.map((row) => {
          const model = row.model.replace(/[^a-zA-Z0-9._/-]/gu, '_')
          return `gde_ai_model_attempts_today{model="${model}",operation="${row.operation}",outcome="${row.outcome}",cost_quality="${row.costQuality}"} ${row.attempts}`
        }),
        '# HELP gde_ai_model_tokens_today_total Provider tokens recorded for the current Moscow day.',
        '# TYPE gde_ai_model_tokens_today_total gauge',
        ...attempts.flatMap((row) => {
          const model = row.model.replace(/[^a-zA-Z0-9._/-]/gu, '_')
          return [
            `gde_ai_model_tokens_today_total{model="${model}",operation="${row.operation}",outcome="${row.outcome}",cost_quality="${row.costQuality}",direction="input"} ${row.inputTokens}`,
            `gde_ai_model_tokens_today_total{model="${model}",operation="${row.operation}",outcome="${row.outcome}",cost_quality="${row.costQuality}",direction="output"} ${row.outputTokens}`,
          ]
        }),
        '# HELP gde_ai_cost_today_rub Cost reported by Polza or estimated from provider token usage.',
        '# TYPE gde_ai_cost_today_rub gauge',
        ...attempts.map((row) => {
          const model = row.model.replace(/[^a-zA-Z0-9._/-]/gu, '_')
          return `gde_ai_cost_today_rub{model="${model}",operation="${row.operation}",outcome="${row.outcome}",quality="${row.costQuality}"} ${(row.amountMicroRub / 1_000_000).toFixed(6)}`
        }),
      ].join('\n') : ''
      return c.text(`${renderMetrics()}${extra ? `${extra}\n` : ''}`, 200, { 'Content-Type': 'text/plain; version=0.0.4; charset=utf-8' })
    })
    .use('/api/*', cors({
      origin: deps.corsOrigins,
      allowHeaders: ['Authorization', 'Content-Type'],
      exposeHeaders: ['Retry-After'],
      allowMethods: ['GET', 'POST', 'PATCH', 'DELETE', 'OPTIONS'],
    }))
    .route('/api', api)
    .onError((error, c) => {
      if (error instanceof HTTPException) return error.getResponse()
      const path = c.req.path.startsWith('/api/photo-searches/') ? '/api/photo-searches' : c.req.path
      console.error('Необработанная ошибка API:', { name: error?.name ?? 'UnknownError', path })
      return c.json({ error: 'internal' as const, message: 'Внутренняя ошибка сервера.' }, 500)
    })
}

export type AppType = ReturnType<typeof createApp>
