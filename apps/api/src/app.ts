import { cors } from 'hono/cors'
import { bearerAuth } from 'hono/bearer-auth'
import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import type { Models } from './llm/models.ts'
import type { PhotoStorage } from './photos.ts'
import { createItemRoutes } from './routes/items.ts'
import { createPhotoRoutes } from './routes/photos.ts'
import { createPlaceRoutes } from './routes/places.ts'
import { createAskRoutes } from './routes/ask.ts'
import { createStorageRoutes } from './routes/storage.ts'
import type { Store } from './store.ts'
import { createAssistantRoutes, type AssistantRouteDeps } from './routes/assistant.ts'
import { renderMetrics } from './telemetry/metrics.ts'

export interface AppDeps {
  store: Store
  photos: PhotoStorage
  models: Models
  token: string
  corsOrigins: string[]
  gitSha: string
  photoWarningBytes: number
  assistant?: AssistantRouteDeps
}

export function createApp(deps: AppDeps) {
  const unauthorized = {
    error: 'unauthorized' as const,
    message: 'Токен доступа неверен или отсутствует.',
  }
  const api = new Hono()
    .get('/health', (c) => c.json({ status: 'ok' as const, sha: deps.gitSha }))
    .use('*', bearerAuth({
      token: deps.token,
      noAuthenticationHeader: { message: unauthorized },
      invalidAuthenticationHeader: { message: unauthorized },
      invalidToken: { message: unauthorized },
    }))
    .route('/', createPlaceRoutes(deps.store, deps.photos, deps.models))
    .route('/', createItemRoutes(deps.store))
    .route('/', createPhotoRoutes(deps.store, deps.photos))
    .route('/', createStorageRoutes(deps.photos, deps.photoWarningBytes))
    .route('/', createAskRoutes(deps.store, deps.models))
    .route('/', createAssistantRoutes(deps.assistant))

  return new Hono()
    .get('/metrics', (c) => c.text(renderMetrics(), 200, { 'Content-Type': 'text/plain; version=0.0.4; charset=utf-8' }))
    .use('/api/*', cors({
      origin: deps.corsOrigins,
      allowHeaders: ['Authorization', 'Content-Type'],
      allowMethods: ['GET', 'POST', 'PATCH', 'DELETE', 'OPTIONS'],
    }))
    .route('/api', api)
    .onError((error, c) => {
      if (error instanceof HTTPException) return error.getResponse()
      console.error('Необработанная ошибка API:', { name: error?.name ?? 'UnknownError', path: c.req.path })
      return c.json({ error: 'internal' as const, message: 'Внутренняя ошибка сервера.' }, 500)
    })
}

export type AppType = ReturnType<typeof createApp>
