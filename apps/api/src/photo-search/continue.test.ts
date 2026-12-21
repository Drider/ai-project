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

it('keeps the original search separate from later photos in the same conversation', async () => {
  const f = await setup()
  const { conversationId } = f.service.continueToConversation(f.photoSearch.id)
  const result = await f.service.enqueueAssistantPhotoMessage(conversationId, {
    clientRequestId: randomUUID(), text: '', photos: [{ bytes: jpeg, mediaType: 'image/jpeg' }],
  })
  expect(result.kind).toBe('accepted')
  const part = f.assistantRepository.getConversation(conversationId)?.events.at(-1)?.part
  if (part?.type !== 'photo_message') throw new Error('expected_photo_message')
  expect(f.service.get(f.photoSearch.id).photoIds).toEqual(f.storedPhotos.map(({ id }) => id))
  await expect(f.service.readPhoto(f.photoSearch.id, part.photoIds[0]!)).rejects.toMatchObject({ code: 'not_found' })
})

it('allows a chat candidate selection after the quick search TTL', async () => {
  const f = await setup()
  const conversation = f.assistantRepository.createConversation()
  const result = await f.service.enqueueAssistantPhotoMessage(conversation.id, {
    clientRequestId: randomUUID(), text: '', photos: [{ bytes: jpeg, mediaType: 'image/jpeg' }],
  })
  expect(result.kind).toBe('accepted')
  const part = f.assistantRepository.getConversation(conversation.id)?.events[0]?.part
  if (part?.type !== 'photo_message') throw new Error('expected_photo_message')
  f.photoRepository.describe(part.searchId, {
    candidates: [f.candidate, { ...f.candidate, id: randomUUID(), name: 'Другой предмет' }], primaryId: null,
  })
  const now = start + 31 * 60_000
  const service = createPhotoSearchService({
    repository: f.photoRepository, photos: f.photos, store: f.store, models: {} as Models,
    now: () => now,
    searchInventory: async () => { await new Promise((resolve) => setTimeout(resolve, 20)); return [] },
  })
  await expect(service.select(part.searchId, { candidateId: f.candidate.id })).resolves.toMatchObject({
    state: 'results', selectedId: f.candidate.id,
  })
})

it('keeps a continued candidate choice selectable from its originating conversation', async () => {
  const f = await setup()
  const otherCandidate = { ...f.candidate, id: randomUUID(), name: 'Приёмник P6F V5' }
  f.photoRepository.describe(f.photoSearch.id, { candidates: [f.candidate, otherCandidate], primaryId: null })
  f.db.prepare('UPDATE photo_searches SET selection=NULL WHERE id=?').run(f.photoSearch.id)
  const { conversationId } = f.service.continueToConversation(f.photoSearch.id)
  const event = f.assistantRepository.getConversation(conversationId)?.events[0]
  expect(event?.part).toMatchObject({ type: 'photo_search', state: 'choose' })
  expect(event?.turnId).toEqual(expect.any(String))
  if (!event?.turnId) throw new Error('expected_completed_source_turn')

  const choice = f.assistantRepository.enqueuePhotoSelection(conversationId, event.turnId, {
    clientRequestId: randomUUID(), candidateId: otherCandidate.id,
  })

  expect(choice).toMatchObject({ kind: 'accepted' })
  if (choice.kind !== 'accepted') throw new Error('expected_accepted_selection')
  expect(f.assistantRepository.getContext(conversationId, choice.turn.id, 12).currentPhotoSelection).toMatchObject({
    sourceTurnId: event.turnId, candidateId: otherCandidate.id, searchId: f.photoSearch.id,
  })
})

it('links a legacy detached candidate choice when reopening its conversation', async () => {
  const f = await setup()
  const otherCandidate = { ...f.candidate, id: randomUUID(), name: 'Приёмник P6F V5' }
  f.photoRepository.describe(f.photoSearch.id, { candidates: [f.candidate, otherCandidate], primaryId: null })
  f.db.prepare('UPDATE photo_searches SET selection=NULL WHERE id=?').run(f.photoSearch.id)
  const { conversationId } = f.service.continueToConversation(f.photoSearch.id)
  const detached = f.db.prepare("SELECT id, turn_id FROM assistant_events WHERE conversation_id=? AND type='photo_search'").get(conversationId) as { id: string; turn_id: string | null }
  if (detached.turn_id) {
    f.db.prepare('UPDATE assistant_events SET turn_id=NULL WHERE id=?').run(detached.id)
    f.db.prepare('DELETE FROM assistant_turns WHERE id=?').run(detached.turn_id)
  }

  const event = f.assistantRepository.getConversation(conversationId)?.events[0]

  expect(event?.part).toMatchObject({ type: 'photo_search', state: 'choose' })
  expect(event?.turnId).toEqual(expect.any(String))
})

async function legacyChoice(withSearchId: boolean) {
  const f = await setup()
  const second = { ...f.candidate, id: randomUUID(), name: 'P6F V5' }
  f.photoRepository.describe(f.photoSearch.id, { candidates: [f.candidate, second], primaryId: null })
  f.db.prepare('UPDATE photo_searches SET selection=NULL, question=NULL WHERE id=?').run(f.photoSearch.id)
  const { conversationId } = f.service.continueToConversation(f.photoSearch.id)
  const original = f.db.prepare("SELECT id, turn_id, payload_json FROM assistant_events WHERE conversation_id=? AND type='photo_search'").get(conversationId) as { id: string; turn_id: string; payload_json: string }
  const payload = JSON.parse(original.payload_json)
  if (!withSearchId) delete payload.searchId
  f.db.prepare('UPDATE assistant_events SET turn_id=NULL, payload_json=? WHERE id=?').run(JSON.stringify(payload), original.id)
  f.db.prepare('DELETE FROM assistant_turns WHERE id=?').run(original.turn_id)
  f.db.prepare('DELETE FROM photo_search_attachments WHERE search_id=?').run(f.photoSearch.id)
  return { f, conversationId, second }
}

it('recovers a stage 3 choice without a historical searchId or turnId', async () => {
  const { f, conversationId } = await legacyChoice(false)
  const event = f.assistantRepository.getConversation(conversationId)?.events[0]
  expect(event?.part).toMatchObject({ type: 'photo_search', searchId: f.photoSearch.id })
  expect(event?.turnId).toBeTruthy()
  expect(f.photoRepository.photos(f.photoSearch.id)).toEqual(f.storedPhotos)
})

it('does not recover a legacy choice when matching searches are ambiguous', async () => {
  const { f, conversationId, second } = await legacyChoice(false)
  f.db.prepare('INSERT INTO photo_searches (id, client_request_id, digest, expires_at, description, continued_conversation_id) VALUES (?, ?, ?, ?, ?, ?)')
    .run(randomUUID(), randomUUID(), 'duplicate', f.photoSearch.expiresAt, JSON.stringify({ candidates: [f.candidate, second], primaryId: f.candidate.id }), conversationId)

  const event = f.assistantRepository.getConversation(conversationId)?.events[0]
  expect(event?.turnId).toBeUndefined()
  expect(event?.part.type === 'photo_search' ? event.part.searchId : 'unexpected').toBeUndefined()
})

it('preserves the original frames after selecting a legacy chat candidate', async () => {
  const { f, conversationId, second } = await legacyChoice(true)
  const event = f.assistantRepository.getConversation(conversationId)?.events[0]
  if (!event?.turnId) throw new Error('missing turn')
  expect(f.photoRepository.photos(f.photoSearch.id)).toEqual(f.storedPhotos)
  const choice = f.assistantRepository.enqueuePhotoSelection(conversationId, event.turnId, {
    clientRequestId: randomUUID(), candidateId: second.id,
  })
  if (choice.kind !== 'accepted') throw new Error('selection was not accepted')
  f.assistantRepository.claimTurn()
  const view = await f.service.select(f.photoSearch.id, { candidateId: second.id })
  f.assistantRepository.appendEvents(choice.turn.id, [{
    type: 'photo_search', searchId: view.id, photoIds: [], candidates: view.candidates, state: view.state,
    selectedId: view.selectedId, query: view.query, question: view.question, answer: view.answer, matches: view.matches,
  }])
  f.assistantRepository.finishTurn(choice.turn.id, 'completed')
  expect(f.photoRepository.photos(f.photoSearch.id)).toEqual(f.storedPhotos)
})
