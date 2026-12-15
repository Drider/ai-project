import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createPhotoStorage } from './photos.ts'
import { createTestApp } from './testing.ts'

const token = 'photo-test-token-123456789012345678901234'
const headers = { Authorization: `Bearer ${token}` }
const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0x00, 0x01])

let photoDir = ''
let app: ReturnType<typeof createTestApp>

async function newApp(photoWarningBytes = 8_589_934_592) {
  photoDir = await mkdtemp(join(tmpdir(), 'gde-photo-test-'))
  app = createTestApp({
    token,
    corsOrigins: ['https://localhost'],
    photoWarningBytes,
    photos: createPhotoStorage(photoDir),
  })
}

async function createPlace() {
  const response = await app.request('/api/places', {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Коробка RC', location: 'шкаф', hint: null }),
  })
  return await response.json() as { id: number }
}

async function upload(placeId: number, bytes: Uint8Array = jpeg) {
  const form = new FormData()
  const fileBytes = new Uint8Array(new ArrayBuffer(bytes.byteLength))
  fileBytes.set(bytes)
  form.set('file', new File([fileBytes], 'photo.jpg', { type: 'image/jpeg' }))
  return app.request(`/api/places/${placeId}/photos`, { method: 'POST', headers, body: form })
}

async function photoFiles() {
  try {
    return await readdir(photoDir)
  } catch {
    return []
  }
}

afterEach(async () => {
  if (photoDir) await rm(photoDir, { recursive: true, force: true })
  photoDir = ''
})

describe('photo API', () => {
  it('сохраняет фото и отдаёт те же байты', async () => {
    await newApp()
    const place = await createPlace()
    const uploaded = await upload(place.id)
    expect(uploaded.status).toBe(201)
    const { id } = await uploaded.json() as { id: number }

    const response = await app.request(`/api/photos/${id}/file`, { headers })
    expect(response.headers.get('content-type')).toBe('image/jpeg')
    expect(response.headers.get('cache-control')).toBe('private, max-age=31536000, immutable')
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(jpeg)
  })

  it('отклоняет текст с расширением .jpg и не сохраняет файл', async () => {
    await newApp()
    const place = await createPlace()
    const uploaded = await upload(place.id, new TextEncoder().encode('not a jpeg'))
    expect(uploaded.status).toBe(415)
    expect((await uploaded.json()).error).toBe('unsupported_image')
    expect(await photoFiles()).toEqual([])
  })

  it('отклоняет файл больше 10 МБ', async () => {
    await newApp()
    const place = await createPlace()
    const oversized = new Uint8Array(10 * 1024 * 1024 + 1)
    const uploaded = await upload(place.id, oversized)
    expect(uploaded.status).toBe(413)
    expect((await uploaded.json()).error).toBe('too_large')
    expect(await photoFiles()).toEqual([])
  })

  it('не оставляет файл, если коробки нет', async () => {
    await newApp()
    const uploaded = await upload(9999)
    expect(uploaded.status).toBe(404)
    expect(await photoFiles()).toEqual([])
  })

  it('удаляет файлы вместе с коробкой', async () => {
    await newApp()
    const place = await createPlace()
    await upload(place.id)
    expect(await photoFiles()).toHaveLength(1)
    expect((await app.request(`/api/places/${place.id}`, { method: 'DELETE', headers })).status).toBe(204)
    expect(await photoFiles()).toEqual([])
  })

  it('показывает фото в коробке до распознавания', async () => {
    await newApp()
    const place = await createPlace()
    const uploaded = await upload(place.id)
    const { id } = await uploaded.json() as { id: number }
    const detail = await app.request(`/api/places/${place.id}`, { headers })
    expect(await detail.json()).toMatchObject({ photoIds: [id], items: [] })
  })

  it('предупреждает при достижении порога объёма фото', async () => {
    await newApp(jpeg.byteLength)
    const place = await createPlace()
    await upload(place.id)
    const response = await app.request('/api/storage', { headers })
    expect(await response.json()).toEqual({
      usedBytes: jpeg.byteLength,
      warningAtBytes: jpeg.byteLength,
      warning: true,
    })
  })
})
