import { zValidator } from '@hono/zod-validator'
import { appearanceSettings } from '@gde/contracts'
import { Hono } from 'hono'
import type { Store } from '../store.ts'

const invalidRequest = {
  error: 'invalid_request' as const,
  message: 'Проверьте введённые данные.',
}

export function createAppearanceRoutes(store: Store) {
  return new Hono()
    .get('/settings/appearance', (c) => {
      c.header('Cache-Control', 'no-store')
      return c.json(store.getAppearance())
    })
    .patch('/settings/appearance', zValidator('json', appearanceSettings, (result, c) => {
      if (!result.success) return c.json(invalidRequest, 400)
    }), (c) => {
      c.header('Cache-Control', 'no-store')
      return c.json(store.setAppearance(c.req.valid('json').theme))
    })
}
