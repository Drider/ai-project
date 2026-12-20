import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { afterEach, describe, expect, it } from 'vitest'
import { openDatabase } from '../db.ts'
import { createAssistantRepository } from '../assistant/repository.ts'
import type { ActionService } from '../assistant/actions.ts'
import { buildModelContext } from '../assistant/context.ts'
import { createPhotoSearchCleanup } from './cleanup.ts'
import { createPhotoSearchRepository } from './repository.ts'
import { createPhotoSearchService, PhotoSearchError } from './service.ts'
import { createPhotoStorage } from '../photos.ts'
import { createStore } from '../store.ts'
import { createApp } from '../app.ts'
import type { Models } from '../llm/models.ts'

const start = Date.parse('2026-12-20T09:00:00Z')
const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 1])
const token = 'continue-test-token-123456789012345678'
const auth = { Authorization: `Bearer ${token}` }
let directories: string[] = []
let openDatabases: ReturnType<typeof openDatabase>[] = []

afterEach(async () => {
  for (const db of openDatabases) db.close()
  openDatabases = []
  await Promise.all(directories.map((directory) => rm(directory, { recursive: true, force: true })))
  directories = []
})

async function setup(expiresAt = start + 30 * 60_000, path?: string) {
  const directory = await mkdtemp(join(tmpdir(), 'gde-photo-continue-'))
  directories.push(directory)
  const db = openDatabase(path ?? ':memory:')
  openDatabases.push(db)
  const store = createStore(db)
  const place = store.createPlace({ name: 'Инструменты', location: 'Верхняя полка', hint: null })
  const item = store.addItems(place.id, [{ name: 'Приёмник', details: 'P10F' }])![0]!
  const photos = createPhotoStorage(join(directory, 'files'))
  const photoRepository = createPhotoSearchRepository(db)
  const photoSearch = photoRepository.create({ id: randomUUID(), clientRequestId: randomUUID(), digest: 'digest', expiresAt, question: 'Где такой P10F?' })
  const storedPhotos = await photoRepository.savePhotos(photoSearch.id, photos, [{ bytes: jpeg, mediaType: 'image/jpeg' }])
  const candidate = { id: randomUUID(), name: 'Приёмник', details: 'Маркировка P10F', photoIndexes: [0] }
  photoRepository.describe(photoSearch.id, { candidates: [candidate], primaryId: candidate.id })
  photoRepository.select(photoSearch.id, { candidateId: candidate.id, query: 'Приёмник P10F', matches: [{ placeId: place.id, itemIds: [item.id], confidence: 'exact' }] })
  const assistantRepository = createAssistantRepository(db, { now: () => new Date(start).toISOString() })
  let now = start
  const service = createPhotoSearchService({
    repository: photoRepository,
    photos,
    store,
    models: {} as Models,
    searchInventory: (async () => []) as never,
    assistant: { enabled: true, repository: assistantRepository },
    now: () => now,
  })
  return { db, directory, store, photos, photoRepository, assistantRepository, service, photoSearch, storedPhotos, candidate, item, place, setNow: (value: number) => { now = value } }
}

describe('continuing a quick photo search in a conversation', () => {
  it('creates one conversation on retries and preserves photos, results, and next-turn context', async () => {
    const fixture = await setup()
    const [first, repeated] = await Promise.all([
      Promise.resolve(fixture.service.continueToConversation(fixture.photoSearch.id)),
      Promise.resolve(fixture.service.continueToConversation(fixture.photoSearch.id)),
    ])

    expect(repeated).toEqual(first)
    expect(fixture.assistantRepository.listConversations().items).toHaveLength(1)
    const page = fixture.assistantRepository.getConversation(first.conversationId)
    expect(page?.events[0]?.part).toMatchObject({
      type: 'photo_search', searchId: fixture.photoSearch.id, photoIds: [fixture.storedPhotos[0]!.id], selectedId: fixture.candidate.id,
      question: 'Где такой P10F?', matches: [{ items: [{ id: fixture.item.id }] }],
    })
    const restoredPhoto = await fixture.photos.read(fixture.assistantRepository.getConversationPhotoFileName(first.conversationId, fixture.storedPhotos[0]!.id)!)
    expect(restoredPhoto.mediaType).toBe('image/jpeg')
    expect(Array.from(restoredPhoto.data)).toEqual(Array.from(jpeg))

    const accepted = fixture.assistantRepository.enqueueMessage(first.conversationId, { clientRequestId: randomUUID(), text: 'Где он лежит сейчас?' })
    expect(accepted.kind).toBe('accepted')
    if (accepted.kind !== 'accepted') throw new Error('expected_accepted_turn')
    const context = buildModelContext(fixture.assistantRepository.getContext(first.conversationId, accepted.turn.id, 12))
    expect(JSON.stringify(context)).toContain('P10F')
    expect(JSON.stringify(context)).toContain('заново проверь каталог инструментом поиска')
  })

  it('rejects an expired search without creating an empty conversation', async () => {
    const fixture = await setup(start + 60_000)
    fixture.setNow(start + 60_000)
    expect(() => fixture.service.continueToConversation(fixture.photoSearch.id)).toThrow(PhotoSearchError)
    expect(fixture.assistantRepository.listConversations().items).toHaveLength(0)
    expect(fixture.photoRepository.photos(fixture.photoSearch.id)).toHaveLength(1)
  })

  it('keeps transferred files when expiry cleanup races after the transfer', async () => {
    const fixture = await setup(start + 60_000)
    const result = fixture.service.continueToConversation(fixture.photoSearch.id)
    fixture.setNow(start + 60_000)
    await createPhotoSearchCleanup(fixture.photoRepository, fixture.photos, () => start + 60_000).run()

    expect(fixture.service.continueToConversation(fixture.photoSearch.id)).toEqual(result)
    expect(fixture.assistantRepository.getConversationPhotoFileName(result.conversationId, fixture.storedPhotos[0]!.id)).toBe(fixture.storedPhotos[0]!.fileName)
    expect(await fixture.photos.listNames()).toContain(fixture.storedPhotos[0]!.fileName)
  })

  it('does not create a conversation when expiry cleanup commits before transfer', async () => {
    const fixture = await setup(start + 60_000)
    fixture.setNow(start + 60_000)
    let listStarted!: () => void
    let releaseList!: () => void
    const listingStarted = new Promise<void>((resolve) => { listStarted = resolve })
    const listGate = new Promise<void>((resolve) => { releaseList = resolve })
    const delayedStorage = {
      ...fixture.photos,
      async listNames() {
        listStarted()
        await listGate
        return fixture.photos.listNames()
      },
    }
    const cleanup = createPhotoSearchCleanup(fixture.photoRepository, delayedStorage, () => start + 60_000)
    const cleanupPromise = cleanup.run()
    await listingStarted

    expect(() => fixture.service.continueToConversation(fixture.photoSearch.id)).toThrow(PhotoSearchError)
    expect(fixture.assistantRepository.listConversations().items).toHaveLength(0)
    releaseList()
    await cleanupPromise
    expect(await fixture.photos.listNames()).not.toContain(fixture.storedPhotos[0]!.fileName)
  })

  it('deletes conversation attachments and releases the final file owner', async () => {
    const fixture = await setup()
    const result = fixture.service.continueToConversation(fixture.photoSearch.id)
    expect(fixture.assistantRepository.deleteConversation(result.conversationId)).toBe('deleted')
    await createPhotoSearchCleanup(fixture.photoRepository, fixture.photos, () => start).run()

    expect(fixture.assistantRepository.getConversationPhotoFileName(result.conversationId, fixture.storedPhotos[0]!.id)).toBeNull()
    expect(await fixture.photos.listNames()).not.toContain(fixture.storedPhotos[0]!.fileName)
  })

  it('blocks deletion while a turn is active or an action awaits confirmation', async () => {
    const fixture = await setup()
    const result = fixture.service.continueToConversation(fixture.photoSearch.id)
    const accepted = fixture.assistantRepository.enqueueMessage(result.conversationId, { clientRequestId: randomUUID(), text: 'Найди его сейчас' })
    expect(accepted.kind).toBe('accepted')
    if (accepted.kind !== 'accepted') throw new Error('expected_accepted_turn')
    expect(fixture.assistantRepository.deleteConversation(result.conversationId)).toBe('busy')

    fixture.assistantRepository.finishTurn(accepted.turn.id, 'completed')
    fixture.db.prepare(`INSERT INTO assistant_actions (id, conversation_id, turn_id, tool_call_id, spec_json, dependencies_json, preview_json, status, expires_at, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)`)
      .run(randomUUID(), result.conversationId, accepted.turn.id, 'action-1', JSON.stringify({ type: 'create_place', input: { name: 'Полка', location: 'Гараж', hint: null } }), '{}', '{}', new Date(start + 60_000).toISOString(), new Date(start).toISOString(), new Date(start).toISOString())
    expect(fixture.assistantRepository.deleteConversation(result.conversationId)).toBe('pending_confirmation')
    expect(fixture.assistantRepository.conversationExists(result.conversationId)).toBe(true)
  })

  it('restores a conversation photo after reopening the database and after quick-search expiry', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'gde-photo-continue-reopen-'))
    directories.push(directory)
    const path = join(directory, 'inventory.sqlite')
    const fixture = await setup(start + 60_000, path)
    const result = fixture.service.continueToConversation(fixture.photoSearch.id)
    fixture.db.close()
    openDatabases = openDatabases.filter((db) => db !== fixture.db)

    const reopened = openDatabase(path)
    openDatabases.push(reopened)
    const repository = createAssistantRepository(reopened, { now: () => new Date(start + 31 * 60_000).toISOString() })
    const photoId = fixture.storedPhotos[0]!.id
    expect(repository.getConversation(result.conversationId)?.events[0]?.part).toMatchObject({ type: 'photo_search', photoIds: [photoId] })
    const fileName = repository.getConversationPhotoFileName(result.conversationId, photoId)
    expect(fileName).toBe(fixture.storedPhotos[0]!.fileName)
    const restoredPhoto = await fixture.photos.read(fileName!)
    expect(restoredPhoto.mediaType).toBe('image/jpeg')
    expect(Array.from(restoredPhoto.data)).toEqual(Array.from(jpeg))
  })

  it('does not move the search when the assistant is disabled', async () => {
    const fixture = await setup()
    const disabled = createPhotoSearchService({
      repository: fixture.photoRepository,
      photos: fixture.photos,
      store: fixture.store,
      models: {} as Models,
      searchInventory: (async () => []) as never,
      assistant: { enabled: false, repository: fixture.assistantRepository },
      now: () => start,
    })

    expect(() => disabled.continueToConversation(fixture.photoSearch.id)).toThrow(PhotoSearchError)
    expect(fixture.assistantRepository.listConversations().items).toHaveLength(0)
    expect(fixture.photoRepository.photos(fixture.photoSearch.id)).toHaveLength(1)
  })

  it('serves continuation and conversation photos through authorized routes', async () => {
    const fixture = await setup()
    const app = createApp({
      store: fixture.store,
      photos: fixture.photos,
      models: {} as Models,
      token,
      corsOrigins: [],
      gitSha: 'test',
      photoWarningBytes: 1000,
      photoSearch: { repository: fixture.photoRepository, photos: fixture.photos, now: () => start },
      assistant: { enabled: true, repository: fixture.assistantRepository, actions: {} as ActionService },
    })
    const response = await app.request(`/api/photo-searches/${fixture.photoSearch.id}/continue`, { method: 'POST', headers: auth })
    expect(response.status).toBe(200)
    const first = await response.json() as { conversationId: string }
    const replay = await app.request(`/api/photo-searches/${fixture.photoSearch.id}/continue`, { method: 'POST', headers: auth })
    expect(await replay.json()).toEqual(first)

    const photoId = fixture.storedPhotos[0]!.id
    const photoResponse = await app.request(`/api/assistant/conversations/${first.conversationId}/photos/${photoId}`, { headers: auth })
    expect(photoResponse.status).toBe(200)
    expect(photoResponse.headers.get('cache-control')).toBe('no-store')
    expect(Array.from(new Uint8Array(await photoResponse.arrayBuffer()))).toEqual(Array.from(jpeg))
    expect((await app.request(`/api/assistant/conversations/${first.conversationId}/photos/${photoId}`)).status).toBe(401)
    const deleted = await app.request(`/api/assistant/conversations/${first.conversationId}`, { method: 'DELETE', headers: auth })
    expect(deleted.status).toBe(204)
    expect((await app.request(`/api/assistant/conversations/${first.conversationId}/photos/${photoId}`, { headers: auth })).status).toBe(404)
  })
})
