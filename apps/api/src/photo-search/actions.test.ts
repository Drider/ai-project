import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { afterEach, describe, expect, it } from 'vitest'
import { openDatabase } from '../db.ts'
import { createAssistantRepository } from '../assistant/repository.ts'
import { createInventoryService } from '../inventory/service.ts'
import { createPhotoStorage } from '../photos.ts'
import { createPhotoSearchRepository } from './repository.ts'
import { createPhotoActionService } from './actions.ts'
import { createStore } from '../store.ts'
import { createPhotoSearchCleanup } from './cleanup.ts'

const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 1, 2, 3])
let directories: string[] = []
const databases: Array<ReturnType<typeof openDatabase>> = []

async function setup() {
  const directory = await mkdtemp(join(tmpdir(), 'gde-photo-action-'))
  directories.push(directory)
  const db = openDatabase(':memory:')
  databases.push(db)
  const store = createStore(db)
  const inventory = createInventoryService(db)
  const sourcePhotos = createPhotoStorage(join(directory, 'search'))
  const itemPhotos = createPhotoStorage(join(directory, 'inventory'))
  const searches = createPhotoSearchRepository(db)
  let now = Date.parse('2026-12-20T09:00:00Z')
  const assistantRepository = createAssistantRepository(db, { now: () => new Date(now).toISOString() })
  const place = store.createPlace({ name: 'Инструменты', location: 'Верхняя полка', hint: null })
  const item = store.addItems(place.id, [{ name: 'Старый предмет', details: null }])![0]!
  const search = searches.create({ id: randomUUID(), clientRequestId: randomUUID(), digest: 'photo-search-digest', expiresAt: now + 30 * 60_000 })
  const storedPhotos = await searches.savePhotos(search.id, sourcePhotos, [{ bytes: jpeg, mediaType: 'image/jpeg' }])
  const candidate = { id: randomUUID(), name: 'Щипцы', details: 'Синие ручки', photoIndexes: [0] }
  searches.describe(search.id, { candidates: [candidate], primaryId: candidate.id })
  searches.select(search.id, { candidateId: candidate.id, query: 'Щипцы синие ручки', matches: [{ placeId: place.id, itemIds: [item.id], confidence: 'exact' }] })
  const actions = createPhotoActionService({ db, inventory, searches, sourcePhotos, itemPhotos, assistantRepository, clock: { now: () => new Date(now).toISOString() } })
  const input = (overrides: Partial<{ clientRequestId: string; candidateId: string; placeId: number; name: string; details: string | null; photoIds: string[] }> = {}) => ({
    clientRequestId: randomUUID(), candidateId: candidate.id, placeId: place.id, name: candidate.name, details: candidate.details,
    photoIds: [storedPhotos[0]!.id], ...overrides,
  })
  const updateInput = (overrides: Partial<{ clientRequestId: string; candidateId: string; itemId: number; name: string; details: string | null; photoIds: string[] }> = {}) => ({
    mode: 'update' as const, clientRequestId: randomUUID(), candidateId: candidate.id, itemId: item.id, photoIds: [], ...overrides,
  })
  return { db, store, inventory, searches, sourcePhotos, itemPhotos, assistantRepository, actions, place, item, search, candidate, storedPhotos, input, updateInput, setNow: (value: number) => { now = value } }
}

afterEach(async () => {
  for (const db of databases.splice(0)) db.close()
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })))
})

describe('photo item actions', () => {
  it('prepares from the main search and commits only explicitly selected photos', async () => {
    const fixture = await setup()
    const action = await fixture.actions.preparePhotoAction(fixture.search.id, fixture.input({ photoIds: [] }))
    expect(action).toMatchObject({ type: 'create_photo_item', status: 'pending' })
    expect(action).not.toHaveProperty('conversationId')
    expect(fixture.store.getPlace(fixture.place.id)?.items).toHaveLength(1)

    const committed = (await fixture.actions.decidePhotoAction(action.id, 'confirm'))!
    expect(committed.status).toBe('committed')
    expect(committed.receipt).toMatchObject({ itemId: expect.any(Number), photoIds: [] })
    expect(fixture.store.getPlace(fixture.place.id)?.items.map(({ name, photoIds }) => ({ name, photoIds }))).toEqual([
      { name: 'Старый предмет', photoIds: [] },
      { name: 'Щипцы', photoIds: [] },
    ])
    expect(await fixture.itemPhotos.getUsedBytes()).toBe(0)
  })

  it('prepares in a continued assistant conversation and records the same confirmation action', async () => {
    const fixture = await setup()
    const event = {
      type: 'photo_search' as const, searchId: fixture.search.id, photoIds: fixture.storedPhotos.map(({ id }) => id),
      candidates: [fixture.candidate], state: 'results' as const, selectedId: fixture.candidate.id,
      query: 'Щипцы', question: null, answer: null, matches: [],
    }
    const continued = fixture.searches.continueSearch(fixture.search.id, Date.parse('2026-12-20T09:00:00Z'), () => fixture.assistantRepository.createConversationFromPhotoSearch(event).id)
    if (continued.kind !== 'created') throw new Error('test_setup_failed')
    const action = await fixture.actions.preparePhotoAction(fixture.search.id, fixture.input(), continued.conversationId)
    expect(action).toMatchObject({ type: 'create_photo_item', status: 'pending', conversationId: continued.conversationId })
    expect(fixture.assistantRepository.getConversation(continued.conversationId)?.events.at(-1)?.part).toMatchObject({ type: 'action', actionId: action.id })
    const committed = (await fixture.actions.decidePhotoAction(action.id, 'confirm', continued.conversationId))!
    expect(committed.status).toBe('committed')
    expect(fixture.assistantRepository.getConversation(continued.conversationId)?.events.at(-1)?.part).toMatchObject({
      type: 'action', actionId: action.id, state: { status: 'committed' },
    })
  })

  it('does not prepare a second action while the conversation has an active turn', async () => {
    const fixture = await setup()
    const event = {
      type: 'photo_search' as const, searchId: fixture.search.id, photoIds: fixture.storedPhotos.map(({ id }) => id),
      candidates: [fixture.candidate], state: 'results' as const, selectedId: fixture.candidate.id,
      query: 'Щипцы', question: null, answer: null, matches: [],
    }
    const continued = fixture.searches.continueSearch(fixture.search.id, Date.parse('2026-12-20T09:00:00Z'), () => fixture.assistantRepository.createConversationFromPhotoSearch(event).id)
    if (continued.kind !== 'created') throw new Error('test_setup_failed')
    const turn = fixture.assistantRepository.enqueueMessage(continued.conversationId, { clientRequestId: randomUUID(), text: 'Найди вещь' })
    expect(turn.kind).toBe('accepted')

    await expect(fixture.actions.preparePhotoAction(fixture.search.id, fixture.input(), continued.conversationId)).rejects.toMatchObject({ code: 'conversation_busy' })
    expect(fixture.db.prepare('SELECT COUNT(*) AS count FROM photo_item_actions').get()).toEqual({ count: 0 })
  })

  it('removes the losing permanent copy when concurrent confirmations commit once', async () => {
    const fixture = await setup()
    const action = await fixture.actions.preparePhotoAction(fixture.search.id, fixture.input())
    const results = await Promise.all([
      fixture.actions.decidePhotoAction(action.id, 'confirm'),
      fixture.actions.decidePhotoAction(action.id, 'confirm'),
    ])

    expect(results.map((result) => result?.status)).toEqual(['committed', 'committed'])
    expect(fixture.store.getPlace(fixture.place.id)?.items).toHaveLength(2)
    expect(await fixture.itemPhotos.listNames()).toHaveLength(1)
  })

  it('cancels without changing the catalog or copying temporary photos', async () => {
    const fixture = await setup()
    const action = await fixture.actions.preparePhotoAction(fixture.search.id, fixture.input())
    const rejected = (await fixture.actions.decidePhotoAction(action.id, 'reject'))!
    expect(rejected.status).toBe('rejected')
    expect(fixture.store.getPlace(fixture.place.id)?.items).toHaveLength(1)
    expect(await fixture.itemPhotos.getUsedBytes()).toBe(0)
    expect(await fixture.sourcePhotos.getUsedBytes()).toBe(jpeg.byteLength)
  })

  it('returns the original receipt on a repeated confirmation and creates one item', async () => {
    const fixture = await setup()
    const action = await fixture.actions.preparePhotoAction(fixture.search.id, fixture.input())
    const first = (await fixture.actions.decidePhotoAction(action.id, 'confirm'))!
    const second = (await fixture.actions.decidePhotoAction(action.id, 'confirm'))!
    expect(second).toEqual(first)
    expect(fixture.store.getPlace(fixture.place.id)?.items).toHaveLength(2)
    expect((await fixture.itemPhotos.listNames())).toHaveLength(1)
  })

  it('rejects repeated preparation with changed data under the same request ID', async () => {
    const fixture = await setup()
    const requestId = randomUUID()
    const first = await fixture.actions.preparePhotoAction(fixture.search.id, fixture.input({ clientRequestId: requestId }))
    const repeated = await fixture.actions.preparePhotoAction(fixture.search.id, fixture.input({ clientRequestId: requestId }))
    expect(repeated.id).toBe(first.id)
    await expect(fixture.actions.preparePhotoAction(fixture.search.id, fixture.input({ clientRequestId: requestId, name: 'Другие щипцы' }))).rejects.toMatchObject({ code: 'idempotency_conflict' })
  })

  it('expires the action when the quick search expires', async () => {
    const fixture = await setup()
    const input = fixture.input()
    const action = await fixture.actions.preparePhotoAction(fixture.search.id, input)
    fixture.setNow(Date.parse('2026-12-20T09:30:00Z'))
    const expired = await fixture.actions.preparePhotoAction(fixture.search.id, input)
    expect(expired.status).toBe('expired')
    expect((await fixture.actions.decidePhotoAction(action.id, 'confirm'))?.status).toBe('expired')
    expect(fixture.store.getPlace(fixture.place.id)?.items).toHaveLength(1)
    expect(await fixture.itemPhotos.getUsedBytes()).toBe(0)
  })

  it('requires a new preview if its box is deleted before confirmation', async () => {
    const fixture = await setup()
    const action = await fixture.actions.preparePhotoAction(fixture.search.id, fixture.input())
    fixture.store.deletePlace(fixture.place.id)
    const conflicted = (await fixture.actions.decidePhotoAction(action.id, 'confirm'))!
    expect(conflicted.status).toBe('conflict')
    expect(conflicted.error?.code).toBe('action_conflict')
    expect(await fixture.itemPhotos.getUsedBytes()).toBe(0)
  })

  it('rejects photos not owned by the source search and candidates from another search', async () => {
    const fixture = await setup()
    const otherSearch = fixture.searches.create({ id: randomUUID(), clientRequestId: randomUUID(), digest: 'other', expiresAt: Date.parse('2026-12-20T09:30:00Z') })
    const otherPhoto = (await fixture.searches.savePhotos(otherSearch.id, fixture.sourcePhotos, [{ bytes: jpeg, mediaType: 'image/jpeg' }]))[0]!
    const otherCandidate = { id: randomUUID(), name: 'Другой предмет', details: null, photoIndexes: [0] }
    fixture.searches.describe(otherSearch.id, { candidates: [otherCandidate], primaryId: otherCandidate.id })
    await expect(fixture.actions.preparePhotoAction(fixture.search.id, fixture.input({ photoIds: [randomUUID()] }))).rejects.toMatchObject({ code: 'invalid_request' })
    await expect(fixture.actions.preparePhotoAction(otherSearch.id, fixture.input({ photoIds: [otherPhoto.id] }))).rejects.toMatchObject({ code: 'invalid_request' })
  })

  it('keeps saved item photos after the search expires and temporary cleanup removes its files', async () => {
    const fixture = await setup()
    const action = await fixture.actions.preparePhotoAction(fixture.search.id, fixture.input())
    const committed = (await fixture.actions.decidePhotoAction(action.id, 'confirm'))!
    fixture.setNow(Date.parse('2026-12-20T09:30:00Z'))
    const cleanup = createPhotoSearchCleanup(fixture.searches, fixture.sourcePhotos, () => Date.parse('2026-12-20T09:30:00Z'))
    await cleanup.run()
    const itemId = committed.receipt?.itemId as number
    const item = fixture.store.getPlace(fixture.place.id)?.items.find(({ id }) => id === itemId)
    expect(item?.photoIds).toHaveLength(1)
    expect(await fixture.itemPhotos.getUsedBytes()).toBe(jpeg.byteLength)
    expect(await fixture.sourcePhotos.getUsedBytes()).toBe(0)
  })

  it('keeps the item photo after deleting the assistant conversation and its source photos', async () => {
    const fixture = await setup()
    const event = {
      type: 'photo_search' as const, searchId: fixture.search.id, photoIds: fixture.storedPhotos.map(({ id }) => id),
      candidates: [fixture.candidate], state: 'results' as const, selectedId: fixture.candidate.id,
      query: 'Щипцы', question: null, answer: null, matches: [],
    }
    const continued = fixture.searches.continueSearch(fixture.search.id, Date.parse('2026-12-20T09:00:00Z'), () => fixture.assistantRepository.createConversationFromPhotoSearch(event).id)
    if (continued.kind !== 'created') throw new Error('test_setup_failed')
    const action = await fixture.actions.preparePhotoAction(fixture.search.id, fixture.input(), continued.conversationId)
    const committed = (await fixture.actions.decidePhotoAction(action.id, 'confirm', continued.conversationId))!
    const itemId = committed.receipt?.itemId as number

    expect(fixture.assistantRepository.deleteConversation(continued.conversationId)).toBe('deleted')
    const cleanup = createPhotoSearchCleanup(fixture.searches, fixture.sourcePhotos, () => Date.parse('2026-12-20T09:00:00Z'))
    await cleanup.run()

    expect(fixture.store.getPlace(fixture.place.id)?.items.find(({ id }) => id === itemId)?.photoIds).toHaveLength(1)
    expect(await fixture.itemPhotos.getUsedBytes()).toBe(jpeg.byteLength)
    expect(await fixture.sourcePhotos.getUsedBytes()).toBe(0)
    expect(fixture.actions.getPhotoAction(action.id)).toBeNull()
  })

  it('adds only selected photos to an existing matching item', async () => {
    const fixture = await setup()
    const action = await fixture.actions.preparePhotoAction(fixture.search.id, fixture.updateInput({ photoIds: [fixture.storedPhotos[0]!.id] }))

    expect(action).toMatchObject({ type: 'update_photo_item', status: 'pending', preview: { operation: 'update_photo_item', item: { id: fixture.item.id, name: 'Старый предмет', details: null, photoIds: [] }, photoIds: [fixture.storedPhotos[0]!.id] } })
    const committed = (await fixture.actions.decidePhotoAction(action.id, 'confirm'))!

    expect(committed.status).toBe('committed')
    expect(committed.receipt).toMatchObject({ itemId: fixture.item.id, photoIds: [expect.any(Number)] })
    expect(fixture.store.getPlace(fixture.place.id)?.items).toEqual([{ id: fixture.item.id, placeId: fixture.place.id, name: 'Старый предмет', details: null, photoIds: committed.receipt?.photoIds }])
    expect(await fixture.itemPhotos.listNames()).toHaveLength(1)
  })

  it('updates characteristics while preserving the existing user note', async () => {
    const fixture = await setup()
    fixture.store.updateItem(fixture.item.id, { details: 'Найдено в коробке' })
    const nextDetails = 'Найдено в коробке. Маркировка P10F.'
    const action = await fixture.actions.preparePhotoAction(fixture.search.id, fixture.updateInput({ details: nextDetails }))
    const committed = (await fixture.actions.decidePhotoAction(action.id, 'confirm'))!

    expect(action.preview).toMatchObject({ item: { details: 'Найдено в коробке' }, after: { details: nextDetails }, photoIds: [] })
    expect(committed.status).toBe('committed')
    expect(fixture.store.getPlace(fixture.place.id)?.items[0]).toMatchObject({ id: fixture.item.id, name: 'Старый предмет', details: nextDetails, photoIds: [] })
    expect(await fixture.itemPhotos.listNames()).toHaveLength(0)
  })

  it('updates characteristics and adds a selected photo in one confirmation', async () => {
    const fixture = await setup()
    const action = await fixture.actions.preparePhotoAction(fixture.search.id, fixture.updateInput({
      name: 'Приёмник P10F', details: 'Сохраняет старую заметку; маркировка P10F.', photoIds: [fixture.storedPhotos[0]!.id],
    }))
    const committed = (await fixture.actions.decidePhotoAction(action.id, 'confirm'))!

    expect(committed.status).toBe('committed')
    expect(fixture.store.getPlace(fixture.place.id)?.items).toHaveLength(1)
    expect(fixture.store.getPlace(fixture.place.id)?.items[0]).toMatchObject({ name: 'Приёмник P10F', details: 'Сохраняет старую заметку; маркировка P10F.', photoIds: [expect.any(Number)] })
  })

  it('does not attach the same source photo to an item twice', async () => {
    const fixture = await setup()
    const photoId = fixture.storedPhotos[0]!.id
    const first = await fixture.actions.preparePhotoAction(fixture.search.id, fixture.updateInput({ photoIds: [photoId] }))
    await fixture.actions.decidePhotoAction(first.id, 'confirm')

    const second = await fixture.actions.preparePhotoAction(fixture.search.id, fixture.updateInput({ details: 'Теперь записана маркировка P10F.', photoIds: [photoId] }))
    expect(second.preview).toMatchObject({ photoIds: [], alreadyAttachedPhotoIds: [photoId] })
    const committed = (await fixture.actions.decidePhotoAction(second.id, 'confirm'))!

    expect(committed.status).toBe('committed')
    expect(fixture.store.getPlace(fixture.place.id)?.items[0]).toMatchObject({ details: 'Теперь записана маркировка P10F.', photoIds: [expect.any(Number)] })
    expect(await fixture.itemPhotos.listNames()).toHaveLength(1)
  })

  it('does not duplicate a matching item photo migrated without source metadata', async () => {
    const fixture = await setup()
    const oldFile = await fixture.itemPhotos.save(jpeg, 'image/jpeg')
    fixture.db.prepare('INSERT INTO item_photos (item_id, file_name) VALUES (?, ?)').run(fixture.item.id, oldFile)
    const action = await fixture.actions.preparePhotoAction(fixture.search.id, fixture.updateInput({ details: 'Маркировка P10F.', photoIds: [fixture.storedPhotos[0]!.id] }))

    expect(action.preview).toMatchObject({ photoIds: [], alreadyAttachedPhotoIds: [fixture.storedPhotos[0]!.id], after: { photoCount: 1 } })

    const committed = (await fixture.actions.decidePhotoAction(action.id, 'confirm'))!

    expect(committed.status).toBe('committed')
    expect(fixture.store.getPlace(fixture.place.id)?.items[0]?.photoIds).toHaveLength(1)
    expect(await fixture.itemPhotos.listNames()).toHaveLength(1)
  })

  it('rejects a photo-only enrichment when identical photo bytes already exist under another search', async () => {
    const fixture = await setup()
    const oldFile = await fixture.itemPhotos.save(jpeg, 'image/jpeg')
    fixture.db.prepare('INSERT INTO item_photos (item_id, file_name) VALUES (?, ?)').run(fixture.item.id, oldFile)

    await expect(fixture.actions.preparePhotoAction(fixture.search.id, fixture.updateInput({ photoIds: [fixture.storedPhotos[0]!.id] })))
      .rejects.toMatchObject({ code: 'invalid_request' })
  })

  it('reloads a pending update action in the assistant with its update type', async () => {
    const fixture = await setup()
    const event = {
      type: 'photo_search' as const, searchId: fixture.search.id, photoIds: fixture.storedPhotos.map(({ id }) => id),
      candidates: [fixture.candidate], state: 'results' as const, selectedId: fixture.candidate.id,
      query: 'Щипцы', question: null, answer: null, matches: [],
    }
    const continued = fixture.searches.continueSearch(fixture.search.id, Date.parse('2026-12-20T09:00:00Z'), () => fixture.assistantRepository.createConversationFromPhotoSearch(event).id)
    if (continued.kind !== 'created') throw new Error('test_setup_failed')
    const action = await fixture.actions.preparePhotoAction(fixture.search.id, fixture.updateInput({ details: 'Маркировка P10F.' }), continued.conversationId)

    expect(fixture.assistantRepository.getConversation(continued.conversationId)?.pendingAction).toMatchObject({ id: action.id, type: 'update_photo_item' })
  })

  it('requires a new confirmation after the item moves', async () => {
    const fixture = await setup()
    const target = fixture.store.createPlace({ name: 'Новая коробка', location: 'Нижняя полка', hint: null })
    const action = await fixture.actions.preparePhotoAction(fixture.search.id, fixture.updateInput({ details: 'Маркировка P10F.', photoIds: [fixture.storedPhotos[0]!.id] }))
    fixture.store.updateItem(fixture.item.id, { placeId: target.id })

    const conflicted = (await fixture.actions.decidePhotoAction(action.id, 'confirm'))!

    expect(conflicted.status).toBe('conflict')
    expect(conflicted.error).toMatchObject({ code: 'action_conflict', current: { item: { id: fixture.item.id, placeId: target.id }, place: { id: target.id } } })
    expect(fixture.store.getPlace(target.id)?.items[0]).toMatchObject({ name: 'Старый предмет', details: null, photoIds: [] })
    expect(await fixture.itemPhotos.listNames()).toHaveLength(0)
    const retried = await fixture.actions.preparePhotoAction(fixture.search.id, fixture.updateInput({ details: 'Маркировка P10F.' }))
    expect(retried).toMatchObject({ status: 'pending', preview: { place: { id: target.id }, item: { id: fixture.item.id, placeId: target.id } } })
  })

  it('cancels enrichment without changing the existing record', async () => {
    const fixture = await setup()
    const action = await fixture.actions.preparePhotoAction(fixture.search.id, fixture.updateInput({ details: 'Маркировка P10F.', photoIds: [fixture.storedPhotos[0]!.id] }))
    const rejected = (await fixture.actions.decidePhotoAction(action.id, 'reject'))!

    expect(rejected.status).toBe('rejected')
    expect(fixture.store.getPlace(fixture.place.id)?.items).toMatchObject([{ id: fixture.item.id, name: 'Старый предмет', details: null, photoIds: [] }])
    expect(await fixture.itemPhotos.listNames()).toHaveLength(0)
  })
})

it('blocks deletion when an expired preview precedes a live one', async () => {
  const f = await setup()
  const start = Date.parse('2026-12-20T09:00:00Z')
  const result = f.searches.continueSearch(f.search.id, start, () =>
    f.assistantRepository.createConversationFromPhotoSearch({
      type: 'photo_search', searchId: f.search.id, photoIds: f.storedPhotos.map(({ id }) => id),
      candidates: [f.candidate], state: 'results', selectedId: f.candidate.id,
      query: 'Щипцы', question: null, answer: null, matches: [],
    }).id)
  if (result.kind !== 'created') throw new Error('expected_conversation')
  const id = result.conversationId
  const first = await f.actions.preparePhotoAction(f.search.id, f.input(), id)
  f.setNow(start + 30 * 60_000 + 1)
  const second = await f.actions.preparePhotoAction(f.search.id, f.input(), id)
  expect(second.status).toBe('pending')
  expect(f.assistantRepository.deleteConversation(id)).toBe('pending_confirmation')
  expect(f.assistantRepository.getConversation(id)?.pendingAction?.id).toBe(second.id)
  expect(f.assistantRepository.enqueueMessage(id, { clientRequestId: randomUUID(), text: 'Продолжить' })).toMatchObject({ kind: 'blocked', code: 'pending_confirmation' })
  const expiredEvents = f.assistantRepository.getConversation(id)?.events.filter(({ part }) => part.type === 'action' && part.actionId === first.id && part.state?.status === 'expired')
  expect(expiredEvents).toHaveLength(1)
  await f.actions.decidePhotoAction(second.id, 'reject', id)
  expect(f.assistantRepository.deleteConversation(id)).toBe('deleted')
})
