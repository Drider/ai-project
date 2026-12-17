import { randomUUID } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import type { AssistantReply, SearchResult } from '@gde/contracts'
import type { AssistantModel, ModelExchange, ModelStep } from '../llm/assistant-model.ts'
import { createActionService } from './actions.ts'
import { createToolRegistry } from './tools.ts'
import { createAssistantRunner } from './runner.ts'
import { createAssistantFixture } from '../testing/assistant-fixtures.ts'
import { configureTelemetrySink } from '../telemetry/metrics.ts'

const emptySearch: SearchResult = { hits: [], coverage: 'full', warnings: [], truncated: false }
const clock = { now: () => new Date().toISOString(), monotonic: () => performance.now() }

function enqueue(fixture: ReturnType<typeof createAssistantFixture>, text: string) {
  const conversation = fixture.repository.createConversation()
  const queued = fixture.repository.enqueueMessage(conversation.id, { clientRequestId: randomUUID(), text })
  if (queued.kind !== 'accepted') throw new Error('test_setup_failed')
  fixture.repository.claimTurn()
  return queued.turn
}

function registry(fixture: ReturnType<typeof createAssistantFixture>, search: { search: (input: { query: string }, signal: AbortSignal) => Promise<unknown> } = { search: async () => emptySearch }) {
  const actions = createActionService({ db: fixture.db, inventory: fixture.inventory, repository: fixture.repository, clock })
  const tools = createToolRegistry({ queries: fixture.queries, search, actions, repository: fixture.repository })
  return { actions, tools }
}

function scriptedModel(steps: ModelStep[], onNext?: (history: ModelExchange[]) => void): AssistantModel {
  let index = 0
  return { async next(history) { onNext?.(history); const step = steps[index++]; if (!step) throw new Error('unexpected_model_call'); return step } }
}

function events(fixture: ReturnType<typeof createAssistantFixture>, conversationId: string) {
  return fixture.repository.getConversation(conversationId)!.events.map(({ part }) => part)
}

describe('assistant runner', () => {
  it('runs a two-tool chain in model-selected order and returns cited evidence', async () => {
    const fixture = createAssistantFixture()
    const place = fixture.store.createPlace({ name: 'Мастерская', location: 'гараж', hint: null })
    fixture.store.addItems(place.id, [{ name: 'Шестерня', details: null }])
    const turn = enqueue(fixture, 'Найди шестерню и покажи коробку')
    const search: SearchResult = { hits: [{ reference: { entity: 'item', entityId: 1, placeId: place.id, match: 'direct' }, entity: { id: 1, name: 'Шестерня' }, excerpt: 'Шестерня', photoIds: [] }], coverage: 'full', warnings: [], truncated: false }
    const { tools } = registry(fixture, { search: async () => search })
    const calls: Array<{ name: string; input: unknown }> = []
    const execute = tools.execute.bind(tools)
    vi.spyOn(tools, 'execute').mockImplementation(async (name, input, context) => { calls.push({ name, input }); return execute(name, input, context) })
    const model = scriptedModel([
      { calls: [{ id: 'search-1', name: 'search_inventory', input: { query: 'шестерня' } }], reply: null },
      { calls: [{ id: 'place-1', name: 'get_place', input: { placeId: search.hits[0]!.reference.placeId } }], reply: null },
      { calls: [], reply: { kind: 'answer', text: 'Шестерня в мастерской.', sources: [{ toolCallId: 'place-1', entity: 'place', entityId: place.id, placeId: place.id, match: 'direct' }] } satisfies AssistantReply },
    ], (history) => {
      if (history.length > 1) expect(history.at(-1)?.role).toBe('results')
    })
    await createAssistantRunner({ repository: fixture.repository, tools, model, clock }).run(turn.id, new AbortController().signal)
    expect(calls.map(({ name }) => name)).toEqual(['search_inventory', 'get_place'])
    expect(calls[1]!.input).toEqual({ placeId: place.id })
    expect(fixture.repository.getTurn(turn.id)?.status).toBe('completed')
    expect(events(fixture, turn.conversationId).filter((part) => part.type === 'assistant_reply')).toHaveLength(1)
    fixture.close()
  })

  it('accepts a clarification without sources when required location is unknown', async () => {
    const fixture = createAssistantFixture()
    const turn = enqueue(fixture, 'Добавь отвёртку')
    const { actions, tools } = registry(fixture)
    const model = scriptedModel([{ calls: [], reply: { kind: 'clarification', text: 'В какую коробку добавить отвёртку?', sources: [] } }])
    await createAssistantRunner({ repository: fixture.repository, tools, model, clock }).run(turn.id, new AbortController().signal)
    expect(actions.get(turn.conversationId, '00000000-0000-4000-8000-000000000000')).toBeNull()
    expect(fixture.queries.count({ entity: 'items' }).count).toBe(0)
    expect(fixture.repository.getTurn(turn.id)?.status).toBe('completed')
    fixture.close()
  })

  it('stops a batch after a pending write and saves results for skipped calls', async () => {
    const fixture = createAssistantFixture()
    const turn = enqueue(fixture, 'Создай место и посчитай вещи')
    const { tools } = registry(fixture)
    const model = scriptedModel([{ calls: [
      { id: 'write-1', name: 'create_place', input: { name: 'Полка', location: 'комната', hint: null } },
      { id: 'count-1', name: 'count_inventory', input: { entity: 'items' } },
    ], reply: null }])
    await createAssistantRunner({ repository: fixture.repository, tools, model, clock }).run(turn.id, new AbortController().signal)
    expect(fixture.repository.getTurn(turn.id)?.status).toBe('awaiting_confirmation')
    expect(fixture.db.prepare('SELECT COUNT(*) AS count FROM places').get()).toEqual({ count: 0 })
    expect(events(fixture, turn.conversationId)).toContainEqual({ type: 'tool_result', toolCallId: 'count-1', outcome: { status: 'error', error: { code: 'call_skipped', message: 'Вызов инструмента не выполнен.', retryable: false } } })
    fixture.close()
  })

  it('does not publish an unsupported answer after a tool failure', async () => {
    const fixture = createAssistantFixture()
    const turn = enqueue(fixture, 'Что лежит в месте 999?')
    const { tools } = registry(fixture)
    const model = scriptedModel([
      { calls: [{ id: 'read-1', name: 'get_place', input: { placeId: 999 } }], reply: null },
      { calls: [], reply: { kind: 'answer', text: 'Там лежит велосипед.', sources: [] } },
    ])
    await createAssistantRunner({ repository: fixture.repository, tools, model, clock }).run(turn.id, new AbortController().signal)
    expect(fixture.repository.getTurn(turn.id)?.status).toBe('failed')
    expect(events(fixture, turn.conversationId).some((part) => part.type === 'assistant_reply')).toBe(false)
    expect(events(fixture, turn.conversationId)).toContainEqual(expect.objectContaining({ type: 'notice', code: 'tool_error' }))
    fixture.close()
  })

  it('replaces an unverified answer with a safe unsupported response', async () => {
    const fixture = createAssistantFixture()
    const turn = enqueue(fixture, 'Сколько вещей?')
    const { tools } = registry(fixture)
    const badCitation: AssistantReply = { kind: 'answer', text: 'Одна вещь.', sources: [{ toolCallId: 'not-called', entity: 'item', entityId: 1, placeId: 1, match: 'direct' }] }
    const model = scriptedModel([{ calls: [], reply: badCitation }])
    await createAssistantRunner({ repository: fixture.repository, tools, model, clock }).run(turn.id, new AbortController().signal)
    expect(fixture.repository.getTurn(turn.id)?.status).toBe('completed')
    expect(events(fixture, turn.conversationId)).toContainEqual(expect.objectContaining({
      type: 'assistant_reply',
      reply: expect.objectContaining({ kind: 'unsupported', sources: [], text: expect.stringContaining('ответить не могу') }),
    }))
    fixture.close()
  })

  it('answers what the assistant can do without relying on the model', async () => {
    const fixture = createAssistantFixture()
    const turn = enqueue(fixture, 'Что ты умеешь?')
    const { tools } = registry(fixture)
    const telemetry: Array<Record<string, unknown>> = []
    configureTelemetrySink((event) => telemetry.push(event))
    try {
      const next = vi.fn(async () => ({ calls: [], reply: 'Я умею искать вещи.' }))
      const model: AssistantModel = { next }
      await createAssistantRunner({ repository: fixture.repository, tools, model, modelId: 'test-assistant', clock }).run(turn.id, new AbortController().signal)

      expect(next).not.toHaveBeenCalled()
      expect(fixture.repository.getTurn(turn.id)?.status).toBe('completed')
      expect(events(fixture, turn.conversationId)).toContainEqual(expect.objectContaining({
        type: 'assistant_reply',
        reply: expect.objectContaining({ kind: 'answer', sources: [], text: expect.stringContaining('подтверждения') }),
      }))
      expect(telemetry).toEqual([])
    } finally {
      configureTelemetrySink(undefined)
      fixture.close()
    }
  })

  it('accepts a plain text final answer after a successful tool call and attaches only server evidence', async () => {
    const fixture = createAssistantFixture()
    const place = fixture.store.createPlace({ name: 'Инструменты', location: 'гараж', hint: null })
    fixture.store.addItems(place.id, [{ name: 'Шестерня', details: null }])
    const turn = enqueue(fixture, 'Сколько записей вещей?')
    const { tools } = registry(fixture)
    const model = scriptedModel([
      { calls: [{ id: 'count-1', name: 'count_inventory', input: { entity: 'items' } }], reply: null },
      { calls: [], reply: 'В инвентаре одна запись вещи.' },
    ])
    await createAssistantRunner({ repository: fixture.repository, tools, model, clock }).run(turn.id, new AbortController().signal)
    expect(fixture.repository.getTurn(turn.id)?.status).toBe('completed')
    expect(events(fixture, turn.conversationId)).toContainEqual({ type: 'assistant_reply', reply: { kind: 'answer', text: 'В инвентаре одна запись вещи.', sources: [] } })
    fixture.close()
  })

  it('replaces model supplied invalid citations with references from successful tools', async () => {
    const fixture = createAssistantFixture()
    const place = fixture.store.createPlace({ name: 'Инструменты', location: 'гараж', hint: null })
    const [item] = fixture.store.addItems(place.id, [{ name: 'Шестерня', details: null }])!
    const turn = enqueue(fixture, 'Найди шестерню')
    const search: SearchResult = { hits: [{ reference: { entity: 'item', entityId: item!.id, placeId: place.id, match: 'direct' }, entity: { id: item!.id, name: item!.name }, excerpt: item!.name, photoIds: [] }], coverage: 'full', warnings: [], truncated: false }
    const { tools } = registry(fixture, { search: async () => search })
    const model = scriptedModel([
      { calls: [{ id: 'search-1', name: 'search_inventory', input: { query: 'шестерня' } }], reply: null },
      { calls: [], reply: { kind: 'answer', text: 'Нашёл шестерню.', sources: [{ toolCallId: 'made-up-call', entity: 'item', entityId: 999, placeId: 999, match: 'direct' }] } },
    ])
    await createAssistantRunner({ repository: fixture.repository, tools, model, clock }).run(turn.id, new AbortController().signal)
    const reply = events(fixture, turn.conversationId).find((part) => part.type === 'assistant_reply')
    expect(fixture.repository.getTurn(turn.id)?.status).toBe('completed')
    expect(reply).toMatchObject({ type: 'assistant_reply', reply: { text: 'Нашёл шестерню.', sources: [{ toolCallId: 'search-1', entity: 'item', entityId: item!.id, placeId: place.id }] } })
    fixture.close()
  })

  it('does not publish an inventory fact when no tool was called', async () => {
    const fixture = createAssistantFixture()
    const turn = enqueue(fixture, 'Сколько у меня велосипедов?')
    const { tools } = registry(fixture)
    const model = scriptedModel([{ calls: [], reply: { kind: 'answer', text: 'У вас два велосипеда.', sources: [] } }])
    await createAssistantRunner({ repository: fixture.repository, tools, model, clock }).run(turn.id, new AbortController().signal)
    expect(fixture.repository.getTurn(turn.id)?.status).toBe('completed')
    expect(events(fixture, turn.conversationId)).toContainEqual(expect.objectContaining({
      type: 'assistant_reply',
      reply: expect.objectContaining({ kind: 'unsupported', sources: [], text: expect.stringContaining('ответить не могу') }),
    }))
    fixture.close()
  })

  it('preserves a clarification without sources when the request lacks required information', async () => {
    const fixture = createAssistantFixture()
    const turn = enqueue(fixture, 'Перенеси отвёртку')
    const { tools } = registry(fixture)
    const model = scriptedModel([{ calls: [], reply: { kind: 'clarification', text: 'В какую коробку перенести отвёртку?', sources: [] } }])
    await createAssistantRunner({ repository: fixture.repository, tools, model, clock }).run(turn.id, new AbortController().signal)
    expect(fixture.repository.getTurn(turn.id)?.status).toBe('completed')
    expect(events(fixture, turn.conversationId)).toContainEqual(expect.objectContaining({
      type: 'assistant_reply',
      reply: { kind: 'clarification', text: 'В какую коробку перенести отвёртку?', sources: [] },
    }))
    fixture.close()
  })

  it('executes at most eight calls and stops the turn at the limit', async () => {
    const fixture = createAssistantFixture()
    const turn = enqueue(fixture, 'Посчитай восемь раз')
    const { tools } = registry(fixture)
    const execute = vi.spyOn(tools, 'execute')
    const calls = Array.from({ length: 8 }, (_, index) => ({ id: `count-${index}`, name: 'count_inventory', input: { entity: 'items' } }))
    const model = scriptedModel([{ calls, reply: null }])
    await createAssistantRunner({ repository: fixture.repository, tools, model, clock }).run(turn.id, new AbortController().signal)
    expect(execute).toHaveBeenCalledTimes(8)
    expect(fixture.repository.getTurn(turn.id)?.status).toBe('failed')
    expect(events(fixture, turn.conversationId)).toContainEqual(expect.objectContaining({ type: 'notice', code: 'turn_limit' }))
    fixture.close()
  })

  it('fails safely when the model exceeds the wall budget', async () => {
    const fixture = createAssistantFixture()
    const turn = enqueue(fixture, 'Ответь')
    const { tools } = registry(fixture)
    let elapsed = 0
    const slowClock = { now: clock.now, monotonic: () => elapsed }
    const model: AssistantModel = { async next() { elapsed = 120_001; return { calls: [], reply: { kind: 'answer', text: 'Готово.', sources: [] } } } }
    await createAssistantRunner({ repository: fixture.repository, tools, model, clock: slowClock }).run(turn.id, new AbortController().signal)
    expect(fixture.repository.getTurn(turn.id)?.status).toBe('failed')
    expect(events(fixture, turn.conversationId)).toContainEqual(expect.objectContaining({ type: 'notice', code: 'turn_timeout' }))
    fixture.close()
  })
})
