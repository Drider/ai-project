import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import type { AssistantEventPart, SendMessageInput } from '@gde/contracts'
import { afterEach, describe, expect, it } from 'vitest'
import { openDatabase } from '../db.ts'
import { createAssistantRepository } from './repository.ts'

const databases: Array<ReturnType<typeof openDatabase>> = []
const directories: string[] = []
const now = '2030-01-01T00:00:00.000Z'
let clockTime = now
const clock = { now: () => clockTime }

afterEach(async () => {
  for (const db of databases.splice(0)) db.close()
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true })
  clockTime = now
})

async function openSharedRepositories() {
  const directory = await mkdtemp(join(tmpdir(), 'gde-assistant-repository-'))
  directories.push(directory)
  const path = join(directory, 'assistant.sqlite')
  const firstDb = openDatabase(path)
  const secondDb = openDatabase(path)
  databases.push(firstDb, secondDb)
  return [createAssistantRepository(firstDb, clock), createAssistantRepository(secondDb, clock)] as const
}

function message(text: string, clientRequestId = randomUUID()): SendMessageInput {
  return { clientRequestId, text }
}

describe('assistant repository', () => {
  it('shares ordered history across repositories and pages events by conversation-bound cursor', async () => {
    const [first, second] = await openSharedRepositories()
    const conversation = first.createConversation()
    const firstTurn = first.enqueueMessage(conversation.id, message('Найди шестерню'))
    expect(firstTurn.kind).toBe('accepted')
    if (firstTurn.kind !== 'accepted') throw new Error('test_setup_failed')
    const claimed = second.claimTurn()
    expect(claimed?.id).toBe(firstTurn.turn.id)
    expect(first.claimTurn()).toBeNull()
    second.appendEvents(firstTurn.turn.id, [{ type: 'assistant_reply', reply: { kind: 'answer', text: 'Нашёл коробку.', sources: [] } }])
    second.finishTurn(firstTurn.turn.id, 'completed')
    const secondMessage = message('Что ещё лежит рядом?')
    const secondTurn = first.enqueueMessage(conversation.id, secondMessage)
    expect(secondTurn.kind).toBe('accepted')

    const firstPage = second.getConversation(conversation.id, { limit: 2 })!
    expect(firstPage.events.map(({ sequence }) => sequence)).toEqual([2, 3])
    expect(firstPage.events[0]?.part.type).toBe('assistant_reply')
    expect(firstPage.events[1]?.part).toEqual({ type: 'user_message', text: 'Что ещё лежит рядом?', clientRequestId: secondMessage.clientRequestId })
    expect(firstPage.nextCursor).toBeTruthy()
    const olderPage = second.getConversation(conversation.id, { cursor: firstPage.nextCursor!, limit: 2 })!
    expect(olderPage.events.map(({ sequence }) => sequence)).toEqual([1])
    const anotherConversation = first.createConversation()
    expect(() => second.getConversation(anotherConversation.id, { cursor: firstPage.nextCursor! })).toThrow('invalid_cursor')
    expect(() => second.getConversation(conversation.id, { cursor: firstPage.nextCursor!, afterSequence: 1 })).toThrow('invalid_cursor')
    expect(() => second.listConversations({ cursor: firstPage.nextCursor! })).toThrow('invalid_cursor')
    const afterSequence = first.getConversation(conversation.id, { afterSequence: 1, limit: 10 })!
    expect(afterSequence.events.map(({ sequence }) => sequence)).toEqual([2, 3])
    const livePage = first.getConversation(conversation.id, { afterSequence: 1, limit: 1 })!
    expect(livePage.events.map(({ sequence }) => sequence)).toEqual([2])
    expect(first.getConversation(conversation.id, { cursor: livePage.nextCursor!, limit: 10 })?.events.map(({ sequence }) => sequence)).toEqual([3])
    const listed = second.listConversations({ limit: 10 }).items.find(({ id }) => id === conversation.id)
    expect(listed?.title).toBe('Найди шестерню')
    expect(listed?.activeTurnId).toBe(secondTurn.kind === 'accepted' ? secondTurn.turn.id : null)
  })

  it('replays the same request, binds idempotency keys to text, and blocks competing turns', async () => {
    const [repository] = await openSharedRepositories()
    const conversation = repository.createConversation()
    const input = message('Покажи коробки')
    const first = repository.enqueueMessage(conversation.id, input)
    expect(first.kind).toBe('accepted')
    if (first.kind !== 'accepted') throw new Error('test_setup_failed')
    expect(repository.enqueueMessage(conversation.id, input)).toMatchObject({ kind: 'replayed', turn: { id: first.turn.id } })
    expect(repository.enqueueMessage(conversation.id, { ...input, text: 'Другое сообщение' })).toMatchObject({ kind: 'blocked', code: 'idempotency_conflict' })
    expect(repository.enqueueMessage(conversation.id, message('Ещё один запрос'))).toMatchObject({ kind: 'blocked', code: 'conversation_busy' })
    repository.claimTurn()
    expect(repository.enqueueMessage(conversation.id, message('Пока запрос работает'))).toMatchObject({ kind: 'blocked', code: 'conversation_busy' })
    repository.finishTurn(first.turn.id, 'completed')
    expect(repository.enqueueMessage(conversation.id, message('Следующий запрос')).kind).toBe('accepted')
  })

  it('caps the pending queue and completes expired accepted turns with a notice', async () => {
    const [repository] = await openSharedRepositories()
    const turns: Array<{ id: string; conversationId: string }> = []
    for (let index = 0; index < 12; index++) {
      const conversation = repository.createConversation()
      const accepted = repository.enqueueMessage(conversation.id, message(`Запрос ${index}`))
      if (accepted.kind !== 'accepted') throw new Error('test_setup_failed')
      turns.push(accepted.turn)
    }
    const overflowConversation = repository.createConversation()
    expect(repository.enqueueMessage(overflowConversation.id, message('Переполнение'))).toMatchObject({ kind: 'blocked', code: 'queue_full' })

    clockTime = '2030-01-01T00:00:44.000Z'
    expect(repository.expireQueuedTurns()).toBe(0)
    clockTime = '2030-01-01T00:00:45.000Z'
    expect(repository.expireQueuedTurns()).toBe(12)
    for (const turn of turns) expect(repository.getTurn(turn.id)).toMatchObject({ status: 'failed', error: { code: 'queue_timeout' } })
    expect(repository.getConversation(turns[0]!.conversationId, { limit: 10 })?.events.some(({ part }) => part.type === 'notice' && part.code === 'queue_timeout')).toBe(true)
  })

  it('expires a pending action before blocking new input and completes its original turn', async () => {
    const [repository] = await openSharedRepositories()
    const conversation = repository.createConversation()
    const pending = repository.enqueueMessage(conversation.id, message('Добавь коробку'))
    if (pending.kind !== 'accepted') throw new Error('test_setup_failed')
    repository.claimTurn()
    repository.finishTurn(pending.turn.id, 'awaiting_confirmation')
    const actionId = randomUUID()
    const db = databases[0]!
    db.prepare(`INSERT INTO assistant_actions (id, conversation_id, turn_id, tool_call_id, spec_json, dependencies_json,
      preview_json, status, expires_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)`)
      .run(actionId, conversation.id, pending.turn.id, 'call-create', JSON.stringify({ type: 'create_place', input: { name: 'Шкаф', location: 'комната', hint: null } }), '[]', '{}', '2030-01-01T00:30:00.000Z', now, now)
    expect(repository.enqueueMessage(conversation.id, message('Пока подтверждаю'))).toMatchObject({ kind: 'blocked', code: 'pending_confirmation' })

    clockTime = '2030-01-01T00:30:00.000Z'
    const next = repository.enqueueMessage(conversation.id, message('Продолжим'))
    expect(next.kind).toBe('accepted')
    expect(db.prepare('SELECT status FROM assistant_actions WHERE id=?').get(actionId)).toEqual({ status: 'expired' })
    expect(repository.getTurn(pending.turn.id)).toMatchObject({ status: 'completed' })
    expect(repository.getConversation(conversation.id, { limit: 20 })?.events.some(({ part }) => part.type === 'notice' && part.code === 'action_expired')).toBe(true)
  })

  it('appends identical tool exchanges idempotently and rejects a conflicting replay', async () => {
    const [repository] = await openSharedRepositories()
    const conversation = repository.createConversation()
    const accepted = repository.enqueueMessage(conversation.id, message('Найди винт'))
    if (accepted.kind !== 'accepted') throw new Error('test_setup_failed')
    const call: AssistantEventPart = { type: 'tool_call', toolCallId: 'call-search', name: 'search_inventory' }
    const result: AssistantEventPart = { type: 'tool_result', toolCallId: 'call-search', outcome: { status: 'ok', data: { hits: [] } } }
    repository.appendEvents(accepted.turn.id, [call, result])
    repository.appendEvents(accepted.turn.id, [call, result])
    expect(repository.getConversation(conversation.id, { limit: 20 })?.events.map(({ part }) => part.type))
      .toEqual(['user_message', 'tool_call', 'tool_result'])
    expect(() => repository.appendEvents(accepted.turn.id, [{ ...result, outcome: { status: 'ok', data: { hits: [{ id: 1 }] } } }]))
      .toThrow('event_conflict')
  })

  it('recovers running turns as interrupted, leaves queued work, and excludes incomplete tool pairs from context', async () => {
    const [repository] = await openSharedRepositories()
    const conversation = repository.createConversation()
    const interrupted = repository.enqueueMessage(conversation.id, message('Сломанный ход'))
    if (interrupted.kind !== 'accepted') throw new Error('test_setup_failed')
    repository.claimTurn()
    repository.appendEvents(interrupted.turn.id, [{ type: 'tool_call', toolCallId: 'call-half', name: 'search_inventory' }])
    const queuedConversation = repository.createConversation()
    const queued = repository.enqueueMessage(queuedConversation.id, message('Ждёт очередь'))
    if (queued.kind !== 'accepted') throw new Error('test_setup_failed')
    expect(repository.recoverInterruptedTurns()).toBe(1)
    expect(repository.getTurn(interrupted.turn.id)).toMatchObject({ status: 'interrupted' })
    expect(repository.getTurn(queued.turn.id)).toMatchObject({ status: 'queued' })
    const next = repository.enqueueMessage(conversation.id, message('Новый ход'))
    if (next.kind !== 'accepted') throw new Error('test_setup_failed')
    expect(repository.getTurn(next.turn.id)).toMatchObject({ status: 'queued' })
    const context = repository.getContext(conversation.id, next.turn.id, 4)
    expect(context.currentUserText).toBe('Новый ход')
    expect(context.completedTurns).toEqual([])
    const latest = repository.getConversation(conversation.id, { afterSequence: 0, limit: 20 })!
    expect(latest.events.some(({ part }) => part.type === 'notice')).toBe(true)
  })

  it('keeps unmatched tool calls out of completed history sent to the model', async () => {
    const [repository] = await openSharedRepositories()
    const conversation = repository.createConversation()
    const previous = repository.enqueueMessage(conversation.id, message('Первый запрос'))
    if (previous.kind !== 'accepted') throw new Error('test_setup_failed')
    repository.claimTurn()
    repository.appendEvents(previous.turn.id, [{ type: 'tool_call', toolCallId: 'call-without-result', name: 'search_inventory' }])
    repository.finishTurn(previous.turn.id, 'completed')
    const current = repository.enqueueMessage(conversation.id, message('Следующий запрос'))
    if (current.kind !== 'accepted') throw new Error('test_setup_failed')
    const context = repository.getContext(conversation.id, current.turn.id, 4)
    expect(context.completedTurns).toHaveLength(1)
    expect(context.completedTurns[0]?.map(({ part }) => part.type)).toEqual(['user_message'])
  })

  it('restores a running turn with a pending action to confirmation instead of interrupting it', async () => {
    const [repository] = await openSharedRepositories()
    const conversation = repository.createConversation()
    const accepted = repository.enqueueMessage(conversation.id, message('Подготовь коробку'))
    if (accepted.kind !== 'accepted') throw new Error('test_setup_failed')
    repository.claimTurn()
    const actionId = randomUUID()
    databases[0]!.prepare(`INSERT INTO assistant_actions (id, conversation_id, turn_id, tool_call_id, spec_json, dependencies_json,
      preview_json, status, expires_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)`)
      .run(actionId, conversation.id, accepted.turn.id, 'call-create', JSON.stringify({ type: 'create_place', input: { name: 'Шкаф', location: 'комната', hint: null } }), '[]', '{}', '2030-01-01T00:30:00.000Z', now, now)

    expect(repository.recoverInterruptedTurns()).toBe(1)
    expect(repository.getTurn(accepted.turn.id)).toMatchObject({ status: 'awaiting_confirmation' })
    expect(repository.getConversation(conversation.id, { limit: 20 })?.pendingAction?.id).toBe(actionId)
    expect(repository.getConversation(conversation.id, { limit: 20 })?.events.some(({ part }) => part.type === 'notice' && part.code === 'turn_interrupted')).toBe(false)
  })
})
