import { randomUUID } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import type { ActionView, AssistantEvent, ConversationPage, ConversationSummary, TurnView } from '@gde/contracts'
import type { ApiClient } from './index.ts'
import { createAssistantSession, type AssistantScheduler } from './assistant-session.ts'

const conversation = (id = '00000000-0000-4000-8000-000000000001'): ConversationSummary => ({ id, title: 'Диалог', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', activeTurnId: null, pendingActionId: null })
const turn = (id = randomUUID(), status: TurnView['status'] = 'running'): TurnView => ({ id, conversationId: conversation().id, status, activity: null })
const action = (status: ActionView['status'] = 'pending'): ActionView => ({ id: '00000000-0000-4000-8000-000000000002', conversationId: conversation().id, type: 'create_place', status, createdAt: '2026-01-01T00:00:00.000Z', expiresAt: '2026-01-01T00:30:00.000Z', preview: { name: 'Стеллаж' }, ...(status === 'committed' ? { receipt: { operation: 'create_place', affectedEntities: [{ entity: 'place', id: 1 }] } } : {}) })
const event = (sequence: number, part: AssistantEvent['part'], turnId?: string): AssistantEvent => ({ id: `00000000-0000-4000-8000-${String(sequence).padStart(12, '0')}`, sequence, conversationId: conversation().id, ...(turnId ? { turnId } : {}), createdAt: '2026-01-01T00:00:00.000Z', part })
const page = (overrides: Partial<ConversationPage> = {}): ConversationPage => ({ conversation: conversation(), events: [], nextCursor: null, activeTurn: null, pendingAction: null, ...overrides })

function makeScheduler() {
  let nextId = 0
  const callbacks = new Map<number, () => void>()
  const scheduler: AssistantScheduler = {
    setTimeout(callback) { const id = ++nextId; callbacks.set(id, callback); return id },
    clearTimeout(handle) { callbacks.delete(handle as number) },
  }
  return { scheduler, callbacks, runNext() { const entry = callbacks.entries().next().value; if (!entry) return; const [id, callback] = entry; callbacks.delete(id); callback() } }
}

function fakeClient(overrides: Partial<ApiClient> = {}): ApiClient {
  return {
    async listPlaces() { return [] }, async getStorageStatus() { return { usedBytes: 0, warningBytes: 0, warning: false } },
    async getPlace() { throw new Error('unused') }, async createPlace() { throw new Error('unused') }, async updatePlace() { throw new Error('unused') }, async deletePlace() {},
    async uploadPhoto() { return 1 }, async loadPhoto() { return new Blob() }, async deletePhoto() {}, async recognize() { return [] }, async addItems() { return [] }, async updateItem() { throw new Error('unused') }, async deleteItem() {}, async ask() { return [] },
    async createConversation() { return conversation() }, async listConversations() { return { items: [], nextCursor: null } }, async getConversation() { return page() },
    async sendMessage() { return turn() }, async getTurn() { return turn() }, async getAction() { return action() }, async decideAction() { return action('committed') },
    ...overrides,
  } as ApiClient
}

describe('assistant conversation session', () => {
  it('polls an active conversation every two seconds and stops while hidden', async () => {
    const timer = makeScheduler()
    const getConversation = vi.fn(async () => page({ activeTurn: turn() }))
    const session = createAssistantSession(fakeClient({ getConversation }), { scheduler: timer.scheduler })
    await session.open(conversation().id)
    expect(timer.callbacks.size).toBe(1)
    timer.runNext()
    await vi.waitFor(() => expect(getConversation).toHaveBeenCalledTimes(2))
    session.setActive(false)
    expect(timer.callbacks.size).toBe(0)
    const before = getConversation.mock.calls.length
    session.setActive(true)
    await vi.waitFor(() => expect(getConversation.mock.calls.length).toBeGreaterThan(before))
    session.dispose()
    expect(timer.callbacks.size).toBe(0)
  })

  it('ignores a stale response from an earlier conversation open', async () => {
    let resolveA!: (value: ConversationPage) => void
    const client = fakeClient({ getConversation: vi.fn((id) => id === 'A' ? new Promise<ConversationPage>((resolve) => { resolveA = resolve }) : Promise.resolve(page({ conversation: conversation('B') }))) })
    const session = createAssistantSession(client)
    const openingA = session.open('A')
    await session.open('B')
    resolveA(page({ conversation: conversation('A') }))
    await openingA
    expect(session.state.conversation?.id).toBe('B')
    session.dispose()
  })

  it('reuses a request ID after a network error and creates a new one for changed text', async () => {
    const ids = ['00000000-0000-4000-8000-000000000010', '00000000-0000-4000-8000-000000000011']
    const sends: Array<{ clientRequestId: string; text: string }> = []
    let first = true
    const client = fakeClient({
      async getConversation() { return page({ conversation: conversation('C') }) },
      async sendMessage(_id, input) { sends.push(input); if (first) { first = false; throw Object.assign(new Error('offline'), { code: 'network' }) } return turn(randomUUID(), 'queued') },
    })
    const session = createAssistantSession(client, { uuid: () => ids.shift()! })
    await session.open('C')
    await session.send('Добавь вещь')
    await session.send('Добавь вещь')
    expect(sends[0]?.clientRequestId).toBe(sends[1]?.clientRequestId)
    await session.send('Добавь другую вещь')
    expect(sends[2]?.clientRequestId).not.toBe(sends[1]?.clientRequestId)
    session.dispose()
  })

  it('reuses a photo message request ID after the server response is lost', async () => {
    const ids = ['00000000-0000-4000-8000-000000000110', '00000000-0000-4000-8000-000000000111']
    const photo = new Blob(['photo'], { type: 'image/jpeg' })
    const sends: Array<{ clientRequestId: string; text: string; photos: Blob[] }> = []
    let first = true
    const session = createAssistantSession(fakeClient({
      async getConversation() { return page({ conversation: conversation('C') }) },
      async sendPhotoMessage(_id, input) { sends.push(input); if (first) { first = false; throw Object.assign(new Error('offline'), { code: 'network' }) } return turn(randomUUID(), 'queued') },
    }), { uuid: () => ids.shift()! })
    await session.open('C')
    await session.sendPhotos('', [photo])
    await session.sendPhotos('', [photo])
    expect(sends[0]?.clientRequestId).toBe(sends[1]?.clientRequestId)
    expect(sends[1]?.text).toBe('')
    session.dispose()
  })

  it('rereads action state after a confirmation network error before enabling retry', async () => {
    let reads = 0
    const client = fakeClient({
      async getConversation() { return page({ conversation: conversation('C'), pendingAction: action() }) },
      async decideAction() { throw Object.assign(new Error('offline'), { code: 'network' }) },
      async getAction() { reads++; return action() },
    })
    const session = createAssistantSession(client)
    await session.open('C')
    await session.decide(action().id, 'confirm')
    expect(reads).toBe(1)
    expect(session.state.pendingAction?.status).toBe('pending')
    expect(session.state.decidingActionId).toBeNull()
    session.dispose()
  })

  it('lets server events clear an optimistic message by request ID, not matching text', async () => {
    const requestId = '00000000-0000-4000-8000-000000000033'
    const old = event(1, { type: 'user_message', clientRequestId: randomUUID(), text: 'Одинаковый текст' }, randomUUID())
    const posted = event(2, { type: 'user_message', clientRequestId: requestId, text: 'Одинаковый текст' }, randomUUID())
    const client = fakeClient({
      async getConversation(_id, query) { return page({ conversation: conversation('C'), events: query?.afterSequence === undefined ? [old] : [posted] }) },
      async sendMessage() { throw Object.assign(new Error('offline'), { code: 'network' }) },
    })
    const session = createAssistantSession(client, { uuid: () => requestId })
    await session.open('C')
    await session.send('Одинаковый текст')
    await session.refresh()
    expect(session.state.optimisticMessage).toBeNull()
    expect(session.state.events).toHaveLength(2)
    session.dispose()
  })

  it('retries an interrupted turn with a fresh request while preserving its old events', async () => {
    const oldTurn = randomUUID()
    const oldUser = event(1, { type: 'user_message', clientRequestId: randomUUID(), text: 'Продолжи прошлый запрос' }, oldTurn)
    const notice = event(2, { type: 'notice', code: 'turn_interrupted', text: 'Остановлено' }, oldTurn)
    let sent: { clientRequestId: string; text: string } | null = null
    const session = createAssistantSession(fakeClient({
      async getConversation() { return page({ conversation: conversation('C'), events: [oldUser, notice] }) },
      async sendMessage(_id, input) { sent = input; return turn(randomUUID(), 'queued') },
    }), { uuid: () => '00000000-0000-4000-8000-000000000099' })
    await session.open('C')
    await session.retryInterrupted()
    expect(sent).toEqual({ clientRequestId: '00000000-0000-4000-8000-000000000099', text: 'Продолжи прошлый запрос' })
    expect(session.state.events).toContainEqual(oldUser)
    session.dispose()
  })

  it('loads every event page after the last known sequence without duplicates', async () => {
    const all = Array.from({ length: 235 }, (_, index) => event(index + 1, { type: 'notice', code: `event_${index + 1}`, text: `Запись ${index + 1}` }))
    const client = fakeClient({ async getConversation(_id, query) {
      if (query?.afterSequence !== undefined) {
        const values = all.filter((entry) => entry.sequence > query.afterSequence!).slice(0, 100)
        const last = values.at(-1)?.sequence ?? 0
        return page({ conversation: conversation('C'), events: values, nextCursor: last < all.length ? `after:${last}` : null })
      }
      const after = Number(query?.cursor?.split(':')[1] ?? '0')
      const values = all.filter((entry) => entry.sequence > after).slice(0, 100)
      const last = values.at(-1)?.sequence ?? 0
      return page({ conversation: conversation('C'), events: values, nextCursor: last < all.length ? `after:${last}` : null })
    } })
    const session = createAssistantSession(client)
    await session.open('C')
    await session.refresh()
    expect(session.state.events).toHaveLength(235)
    expect(session.state.events.at(-1)?.sequence).toBe(235)
    session.dispose()
  })
})

it('allows retry after an undelivered selection and a successful refresh', async () => {
  const sent: string[] = []
  const session = createAssistantSession(fakeClient({
    async selectAssistantPhotoCandidate(_id, _turnId, input) {
      sent.push(input.clientRequestId)
      if (sent.length === 1) throw Object.assign(new Error('offline'), { code: 'network' })
      return turn(randomUUID(), 'completed')
    },
  }))
  const source = randomUUID()
  const candidate = randomUUID()
  try {
    await session.open(conversation().id)
    await session.selectPhotoCandidate(source, candidate)
    await session.refresh()
    expect(session.state.selectingPhotoTurnId).toBeNull()
    await session.selectPhotoCandidate(source, candidate)
    expect(sent).toHaveLength(2)
    expect(sent[1]).toBe(sent[0])
  } finally { session.dispose() }
})

it('shows a retryable attachment error when an interrupted photo cannot load', async () => {
  const sourceTurnId = randomUUID()
  const photoId = randomUUID()
  const client = fakeClient({
    async getConversation() { return page({ conversation: conversation('C'), events: [
      event(1, { type: 'photo_message', searchId: randomUUID(), photoIds: [photoId], text: 'Где эта вещь?', clientRequestId: randomUUID() }, sourceTurnId),
      event(2, { type: 'notice', code: 'turn_interrupted', text: 'Сервер перезапустился.' }, sourceTurnId),
    ] }) },
    async loadConversationPhoto() { throw new Error('attachment_missing') },
  })
  const session = createAssistantSession(client)
  await session.open('C')

  await expect(session.retryInterrupted()).resolves.toBeUndefined()

  expect(session.state.error).toContain('сним')
  session.dispose()
})

it('does not retry an interrupted photo after the conversation changes while loading', async () => {
  const sourceTurnId = randomUUID()
  const photoId = randomUUID()
  const original = event(1, { type: 'photo_message', searchId: randomUUID(), photoIds: [photoId], text: '', clientRequestId: randomUUID() }, sourceTurnId)
  const notice = event(2, { type: 'notice', code: 'turn_interrupted', text: 'Сервер перезапустился.' }, sourceTurnId)
  let resolvePhoto!: (photo: Blob) => void
  const sends: Array<{ clientRequestId: string; text: string; photos: Blob[] }> = []
  const session = createAssistantSession(fakeClient({
    async getConversation(id) { return id === 'C' ? page({ conversation: conversation('C'), events: [original, notice] }) : page({ conversation: conversation(id) }) },
    async loadConversationPhoto() { return new Promise<Blob>((resolve) => { resolvePhoto = resolve }) },
    async sendPhotoMessage(_id, input) { sends.push(input); return turn(randomUUID(), 'queued') },
  }))
  await session.open('C')
  const retry = session.retryInterrupted()
  await Promise.resolve()
  await session.open('D')
  resolvePhoto(new Blob(['frame'], { type: 'image/jpeg' }))
  await retry

  expect(sends).toHaveLength(0)
  session.dispose()
})

it('reuses the same retry key when the interrupted photo POST and refresh both lose their responses', async () => {
  const turnId = randomUUID()
  const original = event(1, { type: 'photo_message', searchId: randomUUID(), photoIds: [randomUUID()], text: 'Фото', clientRequestId: randomUUID() }, turnId)
  const notice = event(2, { type: 'notice', code: 'turn_interrupted', text: 'Перезапуск' }, turnId)
  const ids: string[] = []
  const network = () => Object.assign(new Error('offline'), { code: 'network' })
  const session = createAssistantSession(fakeClient({
    async getConversation() {
      if (ids.length === 1) throw network()
      return page({ events: [original, notice] })
    },
    async loadConversationPhoto() { return new Blob(['frame'], { type: 'image/jpeg' }) },
    async sendPhotoMessage(_id, input) {
      ids.push(input.clientRequestId)
      if (ids.length === 1) throw network()
      return turn(randomUUID(), 'completed')
    },
  }))
  try {
    await session.open(conversation().id)
    await session.retryInterrupted()
    expect(session.state.error).toBeTruthy()
    await session.retryInterrupted()
    expect(ids).toHaveLength(2)
    expect(ids[1]).toBe(ids[0])
  } finally { session.dispose() }
})

it('does not send parallel retries of the same interrupted photo', async () => {
  const turnId = randomUUID()
  const original = event(1, { type: 'photo_message', searchId: randomUUID(), photoIds: [randomUUID()], text: 'Фото', clientRequestId: randomUUID() }, turnId)
  const notice = event(2, { type: 'notice', code: 'turn_interrupted', text: 'Перезапуск' }, turnId)
  let resolvePhoto!: (photo: Blob) => void
  let loads = 0
  const sends: string[] = []
  const session = createAssistantSession(fakeClient({
    async getConversation() { return page({ events: [original, notice] }) },
    async loadConversationPhoto() {
      loads++
      return new Promise<Blob>((resolve) => { resolvePhoto = resolve })
    },
    async sendPhotoMessage(_id, input) { sends.push(input.clientRequestId); return turn(randomUUID(), 'completed') },
  }))
  try {
    await session.open(conversation().id)
    const first = session.retryInterrupted()
    await Promise.resolve()
    await session.retryInterrupted()
    resolvePhoto(new Blob(['frame'], { type: 'image/jpeg' }))
    await first
    expect(loads).toBe(1)
    expect(sends).toHaveLength(1)
  } finally { session.dispose() }
})
