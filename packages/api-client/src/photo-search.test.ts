import { expect, it, vi } from 'vitest'
import { createApiClient } from './index.ts'

it('отправляет три фото и вопрос одним multipart запросом, сохраняя обычный текстовый поиск', async () => {
  let requestForm: FormData | undefined
  const fetcher: typeof fetch = async (input, init) => {
    const request = input instanceof Request ? input : new Request(new URL(String(input), 'https://api.example.test'), init)
    if (request.url.endsWith('/api/ask')) return Response.json({ matches: [] })
    requestForm = await request.formData()
    return Response.json({
      id: '00000000-0000-4000-8000-000000000001', expiresAt: '2026-12-20T09:30:00Z', photoIds: [], candidates: [],
      selectedId: null, query: null, question: 'Где такой P10F?', answer: null, answerNeedsRefresh: false, answerSources: [], state: 'unreadable', matches: [],
    })
  }
  const client = createApiClient({ baseUrl: '', getToken: () => 'token', onUnauthorized: vi.fn(), fetch: fetcher })
  const photo = new Blob([new Uint8Array([0xff, 0xd8, 0xff])], { type: 'image/jpeg' })
  const result = await client.startPhotoSearch('req-1', [photo, photo, photo], 'Где такой P10F?')
  expect([...requestForm!.getAll('photos')]).toHaveLength(3)
  expect(requestForm!.get('question')).toBe('Где такой P10F?')
  expect(result.question).toBe('Где такой P10F?')
  expect(await client.ask('Где ножницы?')).toEqual([])
})

it('loads permanent item photos without browser caching', async () => {
  let request: Request | undefined
  const client = createApiClient({
    baseUrl: '', getToken: () => 'token', onUnauthorized: vi.fn(),
    fetch: async (input, init) => {
      request = input instanceof Request ? input : new Request(new URL(String(input), 'https://api.example.test'), init)
      return new Response(new Blob(['photo'], { type: 'image/jpeg' }))
    },
  })

  await client.loadItemPhoto(4, 9)
  expect(request?.cache).toBe('no-store')
})
