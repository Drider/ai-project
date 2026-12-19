import { beforeEach, describe, expect, it } from 'vitest'
import { createTestApp } from './testing.ts'

const token = 'test-token-123456789012345678901234'
const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }
let app: ReturnType<typeof createTestApp>

beforeEach(() => {
  app = createTestApp({ token, corsOrigins: ['https://localhost'], gitSha: 'test-sha' })
})

async function createPlace(name: string) {
  const response = await app.request('/api/places', {
    method: 'POST',
    headers,
    body: JSON.stringify({ name, location: 'шкаф', hint: null }),
  })
  expect(response.status).toBe(201)
  return await response.json() as { id: number; name: string; location: string; hint: string | null; photoIds: number[]; items: unknown[] }
}

describe('API access and inventory', () => {
  it('закрывает всё, кроме health', async () => {
    const unauthorized = await app.request('/api/places', { headers: { Origin: 'https://localhost' } })
    expect(unauthorized.status).toBe(401)
    expect(unauthorized.headers.get('access-control-allow-origin')).toBe('https://localhost')
    const health = await app.request('/api/health')
    expect(await health.json()).toEqual({ status: 'ok', sha: 'test-sha' })
  })

  it('создаёт коробку, добавляет вещи и возвращает их', async () => {
    const place = await createPlace('Коробка RC')
    const added = await app.request(`/api/places/${place.id}/items`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ items: [
        { name: 'Шестерня', details: null },
        { name: 'Сервомашинка', details: 'MG90S' },
      ] }),
    })
    expect(added.status).toBe(201)

    const detail = await app.request(`/api/places/${place.id}`, { headers })
    expect((await detail.json()).items).toHaveLength(2)
    const places = await app.request('/api/places', { headers })
    expect((await places.json())[0].itemCount).toBe(2)
  })

  it('переносит вещь в другую коробку', async () => {
    const source = await createPlace('Первая')
    const target = await createPlace('Вторая')
    const added = await app.request(`/api/places/${source.id}/items`, {
      method: 'POST', headers,
      body: JSON.stringify({ items: [{ name: 'Провод', details: null }] }),
    })
    const [{ id: itemId }] = await added.json() as [{ id: number }]
    const moved = await app.request(`/api/items/${itemId}`, {
      method: 'PATCH', headers,
      body: JSON.stringify({ placeId: target.id }),
    })
    expect(moved.status).toBe(200)
    expect((await (await app.request(`/api/places/${source.id}`, { headers })).json()).items).toEqual([])
    expect((await (await app.request(`/api/places/${target.id}`, { headers })).json()).items).toHaveLength(1)
  })

  it('не переносит вещь в несуществующую коробку', async () => {
    const place = await createPlace('Коробка')
    const added = await app.request(`/api/places/${place.id}/items`, {
      method: 'POST', headers,
      body: JSON.stringify({ items: [{ name: 'Провод', details: null }] }),
    })
    const [{ id: itemId }] = await added.json() as [{ id: number }]
    const moved = await app.request(`/api/items/${itemId}`, {
      method: 'PATCH', headers,
      body: JSON.stringify({ placeId: 9999 }),
    })
    expect(moved.status).toBe(404)
    expect((await (await app.request(`/api/places/${place.id}`, { headers })).json()).items).toHaveLength(1)
  })

  it('удаляет коробку вместе с вещами', async () => {
    const place = await createPlace('На удаление')
    await app.request(`/api/places/${place.id}/items`, {
      method: 'POST', headers,
      body: JSON.stringify({ items: [{ name: 'Вещь', details: null }] }),
    })
    expect((await app.request(`/api/places/${place.id}`, { method: 'DELETE', headers })).status).toBe(204)
    expect((await app.request(`/api/places/${place.id}`, { headers })).status).toBe(404)
    expect(await (await app.request('/api/places', { headers })).json()).toEqual([])
  })

  it('объясняет неверный ввод', async () => {
    const response = await app.request('/api/places', {
      method: 'POST', headers,
      body: JSON.stringify({ name: ' ', location: 'шкаф', hint: null }),
    })
    expect(response.status).toBe(400)
    const body = await response.json()
    expect(body.error).toBe('invalid_request')
    expect(body.message).toMatch(/[А-Яа-яЁё]/u)
  })

  it('пускает приложение по CORS', async () => {
    const response = await app.request('/api/places', {
      method: 'OPTIONS',
      headers: { Origin: 'https://localhost', 'Access-Control-Request-Method': 'GET' },
    })
    expect(response.headers.get('access-control-allow-origin')).toBe('https://localhost')
  })

  it('показывает счётчики запросов, бюджет, очередь и кэш в Prometheus', async () => {
    await app.request('/api/ask', { method: 'POST', headers, body: JSON.stringify({ question: 'Где шестерня?' }) })
    const response = await app.request('/metrics')
    const metrics = await response.text()
    expect(response.headers.get('content-type')).toContain('text/plain')
    expect(metrics).toContain('gde_ai_requests_total{operation="ask",outcome="success"} 1')
    expect(metrics).toContain('gde_ai_budget_remaining_rub')
    expect(metrics).toContain('gde_ai_model_active')
    expect(metrics).toContain('gde_ai_cache_hits_total')
  })
})
