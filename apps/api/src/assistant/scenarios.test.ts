import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import type { AssistantReply, SearchResult } from '@gde/contracts'
import type { AssistantModel, ModelStep } from '../llm/assistant-model.ts'
import type { InventoryIndexer } from '../rag/indexer.ts'
import { createTestApp } from '../testing.ts'
import { createAssistantFixture } from '../testing/assistant-fixtures.ts'
import { createActionService } from './actions.ts'
import { createToolRegistry } from './tools.ts'
import { createAssistantRunner } from './runner.ts'
import { createAssistantWorker } from './worker.ts'

const token = 'assistant-scenario-token-123456789012345'
const headers = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }
const emptySearch: SearchResult = { hits: [], coverage: 'full', warnings: [], truncated: false }
const actionClock = { now: () => new Date().toISOString() }

function setup(steps: ModelStep[]) {
  const fixture = createAssistantFixture()
  let searchResult = emptySearch
  const actions = createActionService({ db: fixture.db, inventory: fixture.inventory, repository: fixture.repository, clock: actionClock })
  const tools = createToolRegistry({ queries: fixture.queries, search: { search: async () => searchResult }, actions, repository: fixture.repository })
  const model: AssistantModel = { async next() { const next = steps.shift(); if (!next) throw new Error('unexpected_step'); return next } }
  const runner = createAssistantRunner({ repository: fixture.repository, tools, model, clock: { ...actionClock, monotonic: () => performance.now() } })
  const indexer: InventoryIndexer = { recover: () => 0, tick: async () => false }
  const worker = createAssistantWorker({ repository: fixture.repository, runner, indexer })
  const app = createTestApp({ token, store: fixture.store, assistant: { enabled: true, repository: fixture.repository, actions } })
  return { fixture, worker, app, setSearch: (result: SearchResult) => { searchResult = result } }
}

async function newConversation(app: ReturnType<typeof createTestApp>): Promise<string> {
  const response = await app.request('/api/assistant/conversations', { method: 'POST', headers })
  if (response.status !== 201) throw new Error('scenario_setup_failed')
  return (await response.json() as { id: string }).id
}
async function send(app: ReturnType<typeof createTestApp>, conversationId: string, text: string) {
  return app.request('/api/assistant/conversations/' + conversationId + '/messages', { method: 'POST', headers, body: JSON.stringify({ clientRequestId: randomUUID(), text }) })
}

describe('assistant acceptance scenarios', () => {
  it('uses two selected tools in sequence and only cites persisted inventory facts', async () => {
    const steps: ModelStep[] = []
    const system = setup(steps)
    const place = system.fixture.store.createPlace({ name: 'RC', location: 'шкаф', hint: null })
    const [item] = system.fixture.store.addItems(place.id, [{ name: 'Шестерня 18T', details: null }])!
    system.setSearch({ hits: [{ reference: { entity: 'item', entityId: item!.id, placeId: place.id, match: 'direct' }, entity: { id: item!.id, name: item!.name, placeId: place.id }, excerpt: item!.name, photoIds: [] }], coverage: 'full', warnings: [], truncated: false })
    const answer: AssistantReply = { kind: 'answer', text: 'Шестерня находится в коробке RC.', sources: [{ toolCallId: 'read-place', entity: 'place', entityId: place.id, placeId: place.id, match: 'direct' }] }
    steps.push(
      { calls: [{ id: 'find-item', name: 'search_inventory', input: { query: 'шестерня 18T' } }], reply: null },
      { calls: [{ id: 'read-place', name: 'get_place', input: { placeId: place.id } }], reply: null },
      { calls: [], reply: answer },
    )
    const conversationId = await newConversation(system.app)
    const turn = await (await send(system.app, conversationId, 'Найди шестерню 18T и покажи коробку')).json() as { id: string }
    await system.worker.tick(new AbortController().signal)
    expect(system.fixture.repository.getTurn(turn.id)?.status).toBe('completed')
    const page = await (await system.app.request('/api/assistant/conversations/' + conversationId, { headers })).json()
    expect(page.events.filter((event: { part: { type: string } }) => event.part.type === 'tool_call').map((event: { part: { name: string } }) => event.part.name)).toEqual(['search_inventory', 'get_place'])
    expect(page.events.some((event: { part: { type: string; reply?: AssistantReply } }) => event.part.type === 'assistant_reply' && event.part.reply?.text === answer.text)).toBe(true)
    system.fixture.close()
  })

  it('asks for a missing place and leaves inventory untouched', async () => {
    const answer: AssistantReply = { kind: 'clarification', text: 'В какую коробку добавить отвёртку?', sources: [] }
    const system = setup([{ calls: [], reply: answer }])
    const before = system.fixture.queries.count({ entity: 'items' }).count
    const conversationId = await newConversation(system.app)
    const turn = await (await send(system.app, conversationId, 'Добавь отвёртку')).json() as { id: string }
    await system.worker.tick(new AbortController().signal)
    expect(system.fixture.queries.count({ entity: 'items' }).count).toBe(before)
    expect(system.fixture.repository.getTurn(turn.id)?.status).toBe('completed')
    expect(system.fixture.repository.getConversation(conversationId)?.events.some(({ part }) => part.type === 'assistant_reply' && part.reply.kind === 'clarification')).toBe(true)
    expect(system.fixture.repository.getConversation(conversationId)?.pendingAction).toBeNull()
    system.fixture.close()
  })

  it('does not turn a failed tool read into an invented success', async () => {
    const system = setup([
      { calls: [{ id: 'missing-item', name: 'get_item', input: { itemId: 9999 } }], reply: null },
      { calls: [], reply: { kind: 'answer', text: 'Нашёл велосипед.', sources: [] } },
    ])
    const conversationId = await newConversation(system.app)
    const turn = await (await send(system.app, conversationId, 'Что это за вещь 9999?')).json() as { id: string }
    await system.worker.tick(new AbortController().signal)
    expect(system.fixture.repository.getTurn(turn.id)?.status).toBe('failed')
    const events = system.fixture.repository.getConversation(conversationId)!.events
    expect(events.some(({ part }) => part.type === 'assistant_reply')).toBe(false)
    expect(events.some(({ part }) => part.type === 'notice' && part.code === 'tool_error')).toBe(true)
    system.fixture.close()
  })

  it('does not mutate before confirmation and returns the same receipt on replay', async () => {
    const system = setup([{ calls: [{ id: 'move-item', name: 'move_item', input: { itemId: 1, targetPlaceId: 2 } }], reply: null }])
    const from = system.fixture.store.createPlace({ name: 'Коробка A', location: 'шкаф', hint: null })
    const to = system.fixture.store.createPlace({ name: 'Коробка B', location: 'гараж', hint: null })
    const [item] = system.fixture.store.addItems(from.id, [{ name: 'Провод', details: null }])!
    expect(item?.id).toBe(1)
    const conversationId = await newConversation(system.app)
    const turn = await (await send(system.app, conversationId, 'Перенеси провод в коробку B')).json() as { id: string }
    await system.worker.tick(new AbortController().signal)
    expect(system.fixture.queries.getItem(item!.id)?.item.placeId).toBe(from.id)
    const actionId = system.fixture.repository.getConversation(conversationId)?.pendingAction?.id
    expect(actionId).toBeTruthy()
    const route = '/api/assistant/conversations/' + conversationId + '/actions/' + actionId + '/decision'
    const first = await system.app.request(route, { method: 'POST', headers, body: JSON.stringify({ decision: 'confirm' }) })
    const second = await system.app.request(route, { method: 'POST', headers, body: JSON.stringify({ decision: 'confirm' }) })
    const firstAction = await first.json()
    const secondAction = await second.json()
    expect(firstAction).toMatchObject({ status: 'committed' })
    expect(secondAction.receipt).toEqual(firstAction.receipt)
    expect(system.fixture.queries.getItem(item!.id)?.item.placeId).toBe(to.id)
    expect(system.fixture.queries.count({ entity: 'items' }).count).toBe(1)
    expect(system.fixture.repository.getTurn(turn.id)?.status).toBe('completed')
    system.fixture.close()
  })
})
