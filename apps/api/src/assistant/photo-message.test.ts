import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { MockLanguageModelV4 } from 'ai/test'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createActionService } from './actions.ts'
import { createToolRegistry } from './tools.ts'
import { createAssistantRunner } from './runner.ts'
import { createPhotoSearchRepository } from '../photo-search/repository.ts'
import { createPhotoSearchService } from '../photo-search/service.ts'
import { createAssistantFixture } from '../testing/assistant-fixtures.ts'
import { createTestApp } from '../testing.ts'
import { createPhotoStorage } from '../photos.ts'
import { createAiAdmission } from '../llm/admission.ts'
import { createInventoryLookup } from '../llm/search-inventory.ts'

const token = 'photo-message-test-token-123456789012345'
const auth = { Authorization: `Bearer ${token}` }
const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 7, 8, 9])
const directories: string[] = []
const fixtures: Array<ReturnType<typeof createAssistantFixture>> = []
afterEach(async () => {
  for (const fixture of fixtures.splice(0)) fixture.close()
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true })
})

function modelReturning(value: unknown) {
  const text = JSON.stringify(value)
  return new MockLanguageModelV4({ doGenerate: async () => ({
    content: [{ type: 'text' as const, text }], finishReason: { unified: 'stop' as const, raw: undefined },
    usage: { inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: 1, text: 1, reasoning: undefined } }, warnings: [],
  }) })
}

async function setup(description: unknown = { candidates: [{ name: 'Ножницы', details: 'чёрные ручки', photoIndexes: [0] }], primaryIndex: 0 }) {
  const fixture = createAssistantFixture()
  fixtures.push(fixture)
  const directory = await mkdtemp(join(tmpdir(), 'gde-assistant-photo-message-'))
  directories.push(directory)
  const photos = createPhotoStorage(directory)
  const photoRepository = createPhotoSearchRepository(fixture.db)
  const admission = createAiAdmission(fixture.db)
  const vision = modelReturning(description)
  const models = { vision, text: modelReturning('Найдено.') }
  const service = createPhotoSearchService({ repository: photoRepository, photos, store: fixture.store, models, searchInventory: vi.fn().mockResolvedValue([]), admission, assistant: { enabled: true, repository: fixture.repository } })
  const actions = createActionService({ db: fixture.db, inventory: fixture.inventory, repository: fixture.repository, clock: { now: () => new Date().toISOString() } })
  const app = createTestApp({ token, store: fixture.store, admission, photoSearch: { repository: photoRepository, photos }, photoSearchService: service, assistant: { enabled: true, repository: fixture.repository, actions, admission } })
  return { fixture, photos, photoRepository, service, vision, app }
}

function form(clientRequestId: string, text?: string) {
  const body = new FormData()
  body.set('clientRequestId', clientRequestId)
  if (text !== undefined) body.set('text', text)
  body.append('photos', new Blob([jpeg], { type: 'image/jpeg' }), 'frame.jpg')
  return body
}

describe('assistant photo messages', () => {
  it('accepts a photo-only message and safely replays after a lost response', async () => {
    const setupState = await setup()
    const conversation = setupState.fixture.repository.createConversation()
    const clientRequestId = randomUUID()
    const first = await setupState.app.request(`/api/assistant/conversations/${conversation.id}/photo-messages`, { method: 'POST', headers: auth, body: form(clientRequestId) })
    expect(first.status).toBe(202)
    const turn = await first.json() as { id: string }
    const replay = await setupState.app.request(`/api/assistant/conversations/${conversation.id}/photo-messages`, { method: 'POST', headers: auth, body: form(clientRequestId) })
    expect(replay.status).toBe(200)
    expect(await replay.json()).toMatchObject({ id: turn.id })
    expect(await setupState.photos.listNames()).toHaveLength(1)
    expect(setupState.fixture.repository.getConversation(conversation.id)?.events[0]?.part).toMatchObject({ type: 'photo_message', text: '', clientRequestId })
    setupState.fixture.repository.claimTurn()
    const actions = createActionService({ db: setupState.fixture.db, inventory: setupState.fixture.inventory, repository: setupState.fixture.repository, clock: { now: () => new Date().toISOString() } })
    const tools = createToolRegistry({ queries: setupState.fixture.queries, search: { search: async () => ({ hits: [], coverage: 'full', warnings: [], truncated: false }) }, actions, repository: setupState.fixture.repository })
    const runner = createAssistantRunner({
      repository: setupState.fixture.repository, tools, photoSearch: setupState.service,
      model: { next: async () => { throw new Error('ordinary assistant model should not run for a photo search') } },
      clock: { now: () => new Date().toISOString(), monotonic: () => performance.now() },
    })
    await runner.run(turn.id, new AbortController().signal)
    expect(setupState.fixture.repository.getTurn(turn.id)?.status).toBe('completed')
    expect(setupState.fixture.repository.getConversation(conversation.id)?.events.map(({ part }) => part.type)).toContain('photo_search')
  })

  it('preserves a question alongside its photo', async () => {
    const setupState = await setup()
    const conversation = setupState.fixture.repository.createConversation()
    const response = await setupState.app.request(`/api/assistant/conversations/${conversation.id}/photo-messages`, { method: 'POST', headers: auth, body: form(randomUUID(), 'Где лежит такой предмет?') })
    expect(response.status).toBe(202)
    const event = setupState.fixture.repository.getConversation(conversation.id)?.events[0]?.part
    expect(event).toMatchObject({ type: 'photo_message', text: 'Где лежит такой предмет?' })
    if (event?.type !== 'photo_message') throw new Error('test_setup_failed')
    const stored = setupState.photoRepository.findById(event.searchId)
    expect(stored?.question).toBe('Где лежит такой предмет?')
  })

  it('queues a candidate choice for the originating conversation and reuses Vision results', async () => {
    const setupState = await setup({ candidates: [
      { name: 'Приёмник P10F', details: null, photoIndexes: [0] },
      { name: 'Приёмник P6F V5', details: null, photoIndexes: [0] },
    ], primaryIndex: null })
    const conversation = setupState.fixture.repository.createConversation()
    const other = setupState.fixture.repository.createConversation()
    const response = await setupState.app.request(`/api/assistant/conversations/${conversation.id}/photo-messages`, { method: 'POST', headers: auth, body: form(randomUUID()) })
    const photoTurn = await response.json() as { id: string }
    setupState.fixture.repository.claimTurn()
    const part = setupState.fixture.repository.getConversation(conversation.id)?.events.find(({ turnId }) => turnId === photoTurn.id)?.part
    if (part?.type !== 'photo_message') throw new Error('test_setup_failed')
    const view = await setupState.service.processExisting(part.searchId)
    expect(view.state).toBe('choose')
    setupState.fixture.repository.appendEvents(photoTurn.id, [{ type: 'photo_search', searchId: view.id, photoIds: [], candidates: view.candidates, state: view.state, selectedId: view.selectedId, query: view.query, question: view.question, answer: view.answer, matches: view.matches }])
    setupState.fixture.repository.finishTurn(photoTurn.id, 'completed')
    const candidateId = view.candidates[1]!.id
    const body = { clientRequestId: randomUUID(), candidateId }
    const wrongConversation = await setupState.app.request(`/api/assistant/conversations/${other.id}/turns/${photoTurn.id}/photo-selection`, { method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
    expect(wrongConversation.status).toBe(404)
    const selected = await setupState.app.request(`/api/assistant/conversations/${conversation.id}/turns/${photoTurn.id}/photo-selection`, { method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
    expect(selected.status).toBe(202)
    const usage = setupState.fixture.db.prepare("SELECT SUM(requests) AS total FROM ai_daily_usage WHERE user_id='owner'").get()
    expect(usage).toEqual({ total: 1 })
    const selectionTurn = await selected.json() as { id: string }
    const replay = await setupState.app.request(`/api/assistant/conversations/${conversation.id}/turns/${photoTurn.id}/photo-selection`, { method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
    expect(replay.status).toBe(200)
    expect(await replay.json()).toMatchObject({ id: selectionTurn.id })
    setupState.fixture.repository.claimTurn()
    const selectionContext = setupState.fixture.repository.getContext(conversation.id, selectionTurn.id, 12).currentPhotoSelection
    expect(selectionContext).toMatchObject({ sourceTurnId: photoTurn.id, candidateId, searchId: view.id })
    const chosen = await setupState.service.select(view.id, { candidateId })
    expect(chosen).toMatchObject({ state: 'results', selectedId: candidateId })
    expect(setupState.vision.doGenerateCalls).toHaveLength(1)
  })
})

it('keeps every in-flight chat upload during a cleanup sweep', async () => {
  const { createPhotoSearchCleanup } = await import('../photo-search/cleanup.ts')
  const { fixture, photos, photoRepository, service } = await setup()
  const conversation = fixture.repository.createConversation()
  const save = photos.save.bind(photos)
  let saves = 0
  photos.save = async (data, type) => {
    const name = await save(data, type)
    if (++saves === 1) await createPhotoSearchCleanup(photoRepository, photos).run()
    return name
  }
  const input = { bytes: jpeg, mediaType: 'image/jpeg' as const }
  const result = await service.enqueueAssistantPhotoMessage(conversation.id, {
    clientRequestId: randomUUID(), text: '', photos: [input, input],
  })
  expect(result.kind).toBe('accepted')
  const message = fixture.repository.getConversation(conversation.id)?.events[0]?.part
  if (message?.type !== 'photo_message') throw new Error('expected_photo_message')
  expect(message.photoIds).toHaveLength(2)
  for (const id of message.photoIds) {
    await expect(service.readPhoto(message.searchId, id)).resolves.toMatchObject({ mediaType: 'image/jpeg' })
  }
})

it('removes a saved first frame when saving the next frame fails', async () => {
  const { fixture, photos, service } = await setup()
  const conversation = fixture.repository.createConversation()
  const save = photos.save.bind(photos)
  let saves = 0
  photos.save = async (data, type) => {
    if (++saves === 2) throw new Error('disk_write_failed')
    return save(data, type)
  }

  await expect(service.enqueueAssistantPhotoMessage(conversation.id, {
    clientRequestId: randomUUID(), text: '',
    photos: [{ bytes: jpeg, mediaType: 'image/jpeg' }, { bytes: jpeg, mediaType: 'image/jpeg' }],
  })).rejects.toThrow('disk_write_failed')

  await expect(photos.listNames()).resolves.toEqual([])
})
