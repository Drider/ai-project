import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import type { ActionSpec, ToolName } from '@gde/contracts'
import { afterEach, describe, expect, it } from 'vitest'
import { openDatabase } from '../db.ts'
import { createAssistantFixture } from '../testing/assistant-fixtures.ts'
import { createInventoryService, type InventoryChange } from '../inventory/service.ts'
import { createRagIndexStore } from '../rag/index-store.ts'
import { createAssistantRepository } from './repository.ts'
import { createActionService } from './actions.ts'

const openedDatabases: Array<ReturnType<typeof openDatabase>> = []
const directories: string[] = []
let nowMs = Date.parse('2030-01-01T00:00:00.000Z')
const clock = { now: () => new Date(nowMs).toISOString() }

afterEach(async () => {
  for (const db of openedDatabases.splice(0)) db.close()
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true })
  nowMs = Date.parse('2030-01-01T00:00:00.000Z')
})

function newFixture(onChanged?: (changes: InventoryChange[]) => void) {
  const fixture = createAssistantFixture(onChanged)
  return { ...fixture, actions: createActionService({ db: fixture.db, inventory: fixture.inventory, repository: fixture.repository, clock }) }
}

function beginTurn(fixture: ReturnType<typeof newFixture>, tool: ToolName): { conversationId: string; turnId: string; toolCallId: string } {
  const conversation = fixture.repository.createConversation()
  const queued = fixture.repository.enqueueMessage(conversation.id, { clientRequestId: randomUUID(), text: 'Измени инвентарь' })
  if (queued.kind !== 'accepted') throw new Error('test_setup_failed')
  fixture.repository.claimTurn()
  const toolCallId = randomUUID()
  fixture.repository.appendEvents(queued.turn.id, [{ type: 'tool_call', toolCallId, name: tool }])
  return { conversationId: conversation.id, turnId: queued.turn.id, toolCallId }
}

function snapshot(db: ReturnType<typeof openDatabase>) {
  return {
    places: db.prepare('SELECT id, name, location, hint FROM places ORDER BY id').all(),
    items: db.prepare('SELECT id, place_id, name, details FROM items ORDER BY id').all(),
  }
}

describe('assistant action service', () => {
  it('creates a place proposal without writing, then commits it after confirmation', () => {
    const fixture = newFixture()
    const turn = beginTurn(fixture, 'create_place')
    const before = snapshot(fixture.db)
    const spec: ActionSpec = { type: 'create_place', input: { name: 'Шкаф RC', location: 'мастерская', hint: 'модели' } }
    const action = fixture.actions.prepare(turn.conversationId, turn.turnId, turn.toolCallId, spec)
    expect(snapshot(fixture.db)).toEqual(before)
    expect(action).toMatchObject({ status: 'pending', preview: { operation: 'create_place', name: 'Шкаф RC', location: 'мастерская' } })
    expect(fixture.repository.getTurn(turn.turnId)).toMatchObject({ status: 'awaiting_confirmation' })
    const result = fixture.actions.decide(turn.conversationId, action.id, 'confirm')
    expect(result).toMatchObject({ status: 'committed', receipt: { operation: 'create_place' } })
    expect(snapshot(fixture.db).places).toEqual([{ id: 1, name: 'Шкаф RC', location: 'мастерская', hint: 'модели' }])
    expect(fixture.repository.getTurn(turn.turnId)).toMatchObject({ status: 'completed' })
    const events = fixture.repository.getConversation(turn.conversationId, { limit: 20 })!.events
    expect(events.some(({ part }) => part.type === 'tool_result' && part.outcome.status === 'pending_confirmation')).toBe(true)
    expect(events.some(({ part }) => part.type === 'action' && part.state?.status === 'committed' && part.state.receipt?.operation === 'create_place')).toBe(true)
    const next = fixture.repository.enqueueMessage(turn.conversationId, { clientRequestId: randomUUID(), text: 'Что изменилось?' })
    if (next.kind !== 'accepted') throw new Error('test_setup_failed')
    expect(fixture.repository.getContext(turn.conversationId, next.turn.id, 12).currentAction).toMatchObject({ status: 'committed', receipt: { operation: 'create_place' } })
    fixture.close()
  })

  it('prepares and confirms place edits, item additions, item edits, and item moves', () => {
    const fixture = newFixture()
    const first = fixture.store.createPlace({ name: 'Коробка A', location: 'шкаф', hint: null })
    const second = fixture.store.createPlace({ name: 'Коробка B', location: 'гараж', hint: null })
    const [item] = fixture.store.addItems(first.id, [{ name: 'Шестерня', details: '18T' }])!
    const operations: Array<{ spec: ActionSpec; verify(): void }> = [
      {
        spec: { type: 'update_place', input: { placeId: first.id, patch: { name: 'Коробка RC' } } },
        verify: () => expect(fixture.store.getPlace(first.id)?.name).toBe('Коробка RC'),
      },
      {
        spec: { type: 'add_items', input: { placeId: first.id, items: [{ name: 'Мотор', details: null }] } },
        verify: () => expect(fixture.store.getPlace(first.id)?.items.some(({ name }) => name === 'Мотор')).toBe(true),
      },
      {
        spec: { type: 'update_item', input: { itemId: item!.id, patch: { name: 'Шестерня 20T' } } },
        verify: () => expect(fixture.store.getPlace(first.id)?.items.find(({ id }) => id === item!.id)?.name).toBe('Шестерня 20T'),
      },
      {
        spec: { type: 'move_item', input: { itemId: item!.id, targetPlaceId: second.id } },
        verify: () => expect(fixture.store.getPlace(second.id)?.items.some(({ id }) => id === item!.id)).toBe(true),
      },
    ]
    for (const { spec, verify } of operations) {
      const turn = beginTurn(fixture, spec.type)
      const before = snapshot(fixture.db)
      const action = fixture.actions.prepare(turn.conversationId, turn.turnId, turn.toolCallId, spec)
      expect(snapshot(fixture.db)).toEqual(before)
      fixture.actions.decide(turn.conversationId, action.id, 'confirm')
      verify()
    }
    fixture.close()
  })

  it('replays an identical proposal and rejects changed arguments for the same tool call', () => {
    const fixture = newFixture()
    const turn = beginTurn(fixture, 'create_place')
    const original: ActionSpec = { type: 'create_place', input: { name: 'Коробка', location: 'комната', hint: null } }
    const first = fixture.actions.prepare(turn.conversationId, turn.turnId, turn.toolCallId, original)
    const replay = fixture.actions.prepare(turn.conversationId, turn.turnId, turn.toolCallId, original)
    expect(replay.id).toBe(first.id)
    expect(() => fixture.actions.prepare(turn.conversationId, turn.turnId, turn.toolCallId, {
      type: 'create_place', input: { name: 'Другая коробка', location: 'комната', hint: null },
    })).toThrow('action_conflict')
    nowMs += 30 * 60_000
    expect(fixture.actions.prepare(turn.conversationId, turn.turnId, turn.toolCallId, original).status).toBe('expired')
    fixture.close()
  })

  it('does not treat a text reply as confirmation and preserves inventory on rejection', () => {
    const fixture = newFixture()
    const place = fixture.store.createPlace({ name: 'Коробка', location: 'шкаф', hint: null })
    const turn = beginTurn(fixture, 'update_place')
    const action = fixture.actions.prepare(turn.conversationId, turn.turnId, turn.toolCallId, {
      type: 'update_place', input: { placeId: place.id, patch: { name: 'Новая коробка' } },
    })
    const before = snapshot(fixture.db)
    expect(fixture.repository.enqueueMessage(turn.conversationId, { clientRequestId: randomUUID(), text: 'да' })).toMatchObject({ kind: 'blocked', code: 'pending_confirmation' })
    const rejected = fixture.actions.decide(turn.conversationId, action.id, 'reject')
    expect(rejected).toMatchObject({ status: 'rejected', receipt: { decision: 'rejected' } })
    expect(snapshot(fixture.db)).toEqual(before)
    expect(fixture.repository.getTurn(turn.turnId)).toMatchObject({ status: 'completed' })
    fixture.close()
  })

  it('expires at the 30-minute boundary, completes the turn, and returns terminal decisions idempotently', () => {
    const fixture = newFixture()
    const turn = beginTurn(fixture, 'create_place')
    const action = fixture.actions.prepare(turn.conversationId, turn.turnId, turn.toolCallId, {
      type: 'create_place', input: { name: 'Коробка', location: 'шкаф', hint: null },
    })
    nowMs += 29 * 60_000 + 59_000
    expect(fixture.actions.decide(turn.conversationId, action.id, 'confirm')).toMatchObject({ status: 'committed' })
    expect(fixture.actions.decide(turn.conversationId, action.id, 'reject')).toMatchObject({ status: 'committed' })
    fixture.close()

    nowMs = Date.parse('2030-01-01T00:00:00.000Z')
    const expiredFixture = newFixture()
    const expiredTurn = beginTurn(expiredFixture, 'create_place')
    const expiredAction = expiredFixture.actions.prepare(expiredTurn.conversationId, expiredTurn.turnId, expiredTurn.toolCallId, {
      type: 'create_place', input: { name: 'Коробка', location: 'шкаф', hint: null },
    })
    nowMs = Date.parse('2030-01-01T00:00:00.000Z') + 30 * 60_000
    expect(expiredFixture.actions.decide(expiredTurn.conversationId, expiredAction.id, 'confirm')).toMatchObject({ status: 'expired', receipt: { decision: 'expired' } })
    expect(snapshot(expiredFixture.db).places).toHaveLength(0)
    expect(expiredFixture.repository.getTurn(expiredTurn.turnId)).toMatchObject({ status: 'completed' })
    expiredFixture.close()
  })

  it('marks a changed dependency as conflict and never applies the stale proposal', () => {
    const fixture = newFixture()
    const place = fixture.store.createPlace({ name: 'Коробка', location: 'шкаф', hint: null })
    const [item] = fixture.store.addItems(place.id, [{ name: 'Шестерня', details: null }])!
    const turn = beginTurn(fixture, 'update_item')
    const action = fixture.actions.prepare(turn.conversationId, turn.turnId, turn.toolCallId, {
      type: 'update_item', input: { itemId: item!.id, patch: { name: 'Мотор' } },
    })
    fixture.store.updateItem(item!.id, { details: 'изменено вручную' })
    const result = fixture.actions.decide(turn.conversationId, action.id, 'confirm')
    expect(result).toMatchObject({ status: 'conflict', error: { code: 'action_conflict' } })
    expect(fixture.store.getPlace(place.id)?.items[0]).toMatchObject({ name: 'Шестерня', details: 'изменено вручную' })
    fixture.close()
  })

  it('serializes competing decisions across SQLite connections and applies only once', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'gde-actions-concurrent-'))
    directories.push(directory)
    const path = join(directory, 'inventory.sqlite')
    const firstDb = openDatabase(path)
    const secondDb = openDatabase(path)
    openedDatabases.push(firstDb, secondDb)
    const firstIndex = createRagIndexStore(firstDb)
    const secondIndex = createRagIndexStore(secondDb)
    const firstInventory = createInventoryService(firstDb, { onChanged: firstIndex.syncChanges })
    const secondInventory = createInventoryService(secondDb, { onChanged: secondIndex.syncChanges })
    const repository = createAssistantRepository(firstDb, clock)
    const secondRepository = createAssistantRepository(secondDb, clock)
    const firstActions = createActionService({ db: firstDb, inventory: firstInventory, repository, clock })
    const secondActions = createActionService({ db: secondDb, inventory: secondInventory, repository: secondRepository, clock })
    const conversation = repository.createConversation()
    const queued = repository.enqueueMessage(conversation.id, { clientRequestId: randomUUID(), text: 'Добавь коробку' })
    if (queued.kind !== 'accepted') throw new Error('test_setup_failed')
    repository.claimTurn()
    const toolCallId = randomUUID()
    repository.appendEvents(queued.turn.id, [{ type: 'tool_call', toolCallId, name: 'create_place' }])
    const action = firstActions.prepare(conversation.id, queued.turn.id, toolCallId, {
      type: 'create_place', input: { name: 'Коробка', location: 'шкаф', hint: null },
    })
    const results = await Promise.all([
      Promise.resolve(firstActions.decide(conversation.id, action.id, 'confirm')),
      Promise.resolve(secondActions.decide(conversation.id, action.id, 'reject')),
    ])
    expect(results.map((result) => result?.status)).toEqual(['committed', 'committed'])
    expect(results[0]?.receipt).toEqual(results[1]?.receipt)
    expect(firstDb.prepare('SELECT COUNT(*) AS count FROM places').get()).toEqual({ count: 1 })
  })

  it('rolls back inventory and index changes, then records a safe failed result', () => {
    const fixture = newFixture()
    const place = fixture.store.createPlace({ name: 'Коробка', location: 'шкаф', hint: null })
    const [item] = fixture.store.addItems(place.id, [{ name: 'Шестерня', details: null }])!
    const failingInventory = createInventoryService(fixture.db, {
      onChanged(changes) { fixture.index.syncChanges(changes); throw new Error('index unavailable') },
    })
    const actions = createActionService({ db: fixture.db, inventory: failingInventory, repository: fixture.repository, clock })
    const turn = beginTurn(fixture, 'update_item')
    const action = actions.prepare(turn.conversationId, turn.turnId, turn.toolCallId, {
      type: 'update_item', input: { itemId: item!.id, patch: { name: 'Мотор' } },
    })
    const result = actions.decide(turn.conversationId, action.id, 'confirm')
    expect(result).toMatchObject({ status: 'failed', error: { code: 'action_failed' } })
    expect(fixture.store.getPlace(place.id)?.items[0]?.name).toBe('Шестерня')
    expect(fixture.db.prepare("SELECT document_text FROM rag_documents WHERE entity_type='item' AND entity_id=?").get(item!.id))
      .toEqual({ document_text: 'Шестерня. Коробка. шкаф' })
    fixture.close()
  })
})
