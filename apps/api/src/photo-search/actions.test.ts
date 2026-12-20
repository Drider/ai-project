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
  searches.select(search.id, { candidateId: candidate.id, query: 'Щипцы синие ручки', matches: [] })
  const actions = createPhotoActionService({ db, inventory, searches, sourcePhotos, itemPhotos, assistantRepository, clock: { now: () => new Date(now).toISOString() } })
  const input = (overrides: Partial<{ clientRequestId: string; candidateId: string; placeId: number; name: string; details: string | null; photoIds: string[] }> = {}) => ({
    clientRequestId: randomUUID(), candidateId: candidate.id, placeId: place.id, name: candidate.name, details: candidate.details,
    photoIds: [storedPhotos[0]!.id], ...overrides,
  })
  return { db, store, inventory, searches, sourcePhotos, itemPhotos, assistantRepository, actions, place, item, search, candidate, storedPhotos, input, setNow: (value: number) => { now = value } }
}

afterEach(async () => {
  for (const db of databases.splice(0)) db.close()
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })))
})

describe('photo item actions', () => {
  it('prepares from the main search and commits only explicitly selected photos', async () => {
    const fixture = await setup()
    const action = fixture.actions.preparePhotoAction(fixture.search.id, fixture.input({ photoIds: [] }))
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
    const action = fixture.actions.preparePhotoAction(fixture.search.id, fixture.input(), continued.conversationId)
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

    expect(() => fixture.actions.preparePhotoAction(fixture.search.id, fixture.input(), continued.conversationId)).toThrow(expect.objectContaining({ code: 'conversation_busy' }))
    expect(fixture.db.prepare('SELECT COUNT(*) AS count FROM photo_item_actions').get()).toEqual({ count: 0 })
  })

  it('removes the losing permanent copy when concurrent confirmations commit once', async () => {
    const fixture = await setup()
    const action = fixture.actions.preparePhotoAction(fixture.search.id, fixture.input())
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
    const action = fixture.actions.preparePhotoAction(fixture.search.id, fixture.input())
    const rejected = (await fixture.actions.decidePhotoAction(action.id, 'reject'))!
    expect(rejected.status).toBe('rejected')
    expect(fixture.store.getPlace(fixture.place.id)?.items).toHaveLength(1)
    expect(await fixture.itemPhotos.getUsedBytes()).toBe(0)
    expect(await fixture.sourcePhotos.getUsedBytes()).toBe(jpeg.byteLength)
  })

  it('returns the original receipt on a repeated confirmation and creates one item', async () => {
    const fixture = await setup()
    const action = fixture.actions.preparePhotoAction(fixture.search.id, fixture.input())
    const first = (await fixture.actions.decidePhotoAction(action.id, 'confirm'))!
    const second = (await fixture.actions.decidePhotoAction(action.id, 'confirm'))!
    expect(second).toEqual(first)
    expect(fixture.store.getPlace(fixture.place.id)?.items).toHaveLength(2)
    expect((await fixture.itemPhotos.listNames())).toHaveLength(1)
  })

  it('rejects repeated preparation with changed data under the same request ID', async () => {
    const fixture = await setup()
    const requestId = randomUUID()
    const first = fixture.actions.preparePhotoAction(fixture.search.id, fixture.input({ clientRequestId: requestId }))
    const repeated = fixture.actions.preparePhotoAction(fixture.search.id, fixture.input({ clientRequestId: requestId }))
    expect(repeated.id).toBe(first.id)
    expect(() => fixture.actions.preparePhotoAction(fixture.search.id, fixture.input({ clientRequestId: requestId, name: 'Другие щипцы' }))).toThrow(expect.objectContaining({ code: 'idempotency_conflict' }))
  })

  it('expires the action when the quick search expires', async () => {
    const fixture = await setup()
    const input = fixture.input()
    const action = fixture.actions.preparePhotoAction(fixture.search.id, input)
    fixture.setNow(Date.parse('2026-12-20T09:30:00Z'))
    const expired = fixture.actions.preparePhotoAction(fixture.search.id, input)
    expect(expired.status).toBe('expired')
    expect((await fixture.actions.decidePhotoAction(action.id, 'confirm'))?.status).toBe('expired')
    expect(fixture.store.getPlace(fixture.place.id)?.items).toHaveLength(1)
    expect(await fixture.itemPhotos.getUsedBytes()).toBe(0)
  })

  it('requires a new preview if its box is deleted before confirmation', async () => {
    const fixture = await setup()
    const action = fixture.actions.preparePhotoAction(fixture.search.id, fixture.input())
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
    expect(() => fixture.actions.preparePhotoAction(fixture.search.id, fixture.input({ photoIds: [randomUUID()] }))).toThrow(expect.objectContaining({ code: 'invalid_request' }))
    expect(() => fixture.actions.preparePhotoAction(otherSearch.id, fixture.input({ photoIds: [otherPhoto.id] }))).toThrow(expect.objectContaining({ code: 'invalid_request' }))
  })

  it('keeps saved item photos after the search expires and temporary cleanup removes its files', async () => {
    const fixture = await setup()
    const action = fixture.actions.preparePhotoAction(fixture.search.id, fixture.input())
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
    const action = fixture.actions.preparePhotoAction(fixture.search.id, fixture.input(), continued.conversationId)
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
})
