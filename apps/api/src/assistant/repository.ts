import { createHash, randomUUID } from 'node:crypto'
import type Database from 'better-sqlite3'
import {
  actionView,
  photoItemActionView,
  assistantEvent,
  assistantEventPart,
  conversationSummary,
  type ActionView,
  type AssistantActionView,
  type PhotoItemActionView,
  type AssistantEvent,
  type AssistantEventPart,
  type ConversationPage,
  type ConversationSummary,
  type SendMessageInput,
  type TurnView,
} from '@gde/contracts'

export interface Page<T> { items: T[]; nextCursor: string | null }
export interface ContextHistory {
  completedTurns: AssistantEvent[][]
  currentUserText: string
  currentAction: ActionView | null
  currentPhotoMessage?: Extract<AssistantEventPart, { type: 'photo_message' }> | null
  currentPhotoSelection?: Extract<AssistantEventPart, { type: 'photo_selection' }> & { searchId: string } | null
}
export interface EnqueuePhotoMessageInput {
  clientRequestId: string
  text: string
  searchId: string
  photoIds: string[]
  digest: string
}
export interface EnqueuePhotoSelectionInput {
  clientRequestId: string
  candidateId: string
  query?: string
}
export type EnqueueResult =
  | { kind: 'accepted'; turn: TurnView }
  | { kind: 'replayed'; turn: TurnView }
  | { kind: 'blocked'; code: 'conversation_busy' | 'pending_confirmation' | 'idempotency_conflict' | 'request_limit' | 'queue_full'; action?: AssistantActionView; resetAt?: string }
export interface AssistantRepository {
  createConversation(): ConversationSummary
  createConversationFromPhotoSearch(part: Extract<AssistantEventPart, { type: 'photo_search' }>): ConversationSummary
  listConversations(page?: { cursor?: string; limit?: number }): Page<ConversationSummary>
  getConversation(id: string, page?: { cursor?: string; limit?: number; afterSequence?: number }): ConversationPage | null
  conversationExists(id: string): boolean
  getConversationPhotoFileName(conversationId: string, photoId: string): string | null
  deleteConversation(id: string): 'deleted' | 'not_found' | 'busy' | 'pending_confirmation'
  getContext(conversationId: string, turnId: string, maxTurns: number): ContextHistory
  enqueueMessage(id: string, input: SendMessageInput, beforeAccept?: () => { allowed: boolean; resetAt: string }): EnqueueResult
  enqueuePhotoMessage(id: string, input: EnqueuePhotoMessageInput, beforeAccept?: () => { allowed: boolean; resetAt: string }): EnqueueResult
  enqueuePhotoSelection(id: string, sourceTurnId: string, input: EnqueuePhotoSelectionInput): EnqueueResult | { kind: 'invalid_selection' }
  getPhotoSearchEvent(conversationId: string, turnId: string): Extract<AssistantEventPart, { type: 'photo_search' }> | null
  getTurn(id: string): TurnView | null
  expireQueuedTurns(): number
  claimTurn(): TurnView | null
  appendEvents(turnId: string, parts: AssistantEventPart[]): void
  appendConversationEvent(conversationId: string, part: AssistantEventPart): void
  finishTurn(id: string, status: TurnView['status'], error?: Record<string, unknown>): void
  recoverInterruptedTurns(): number
}
export interface RepositoryClock { now(): string }

interface ConversationRow { id: string; title: string; created_at: string; updated_at: string; active_turn_id: string | null; pending_action_id: string | null }
interface TurnRow { id: string; conversation_id: string; status: TurnView['status']; activity: string | null; error_json: string | null }
interface EventRow { id: string; conversation_id: string; turn_id: string | null; sequence: number; payload_json: string; created_at: string }
interface ActionRow { id: string; conversation_id: string; turn_id: string; spec_json: string; status: ActionView['status']; created_at: string; expires_at: string; preview_json: string; receipt_json: string | null; error_json: string | null }
interface PhotoActionRow { id: string; conversation_id: string; status: PhotoItemActionView['status']; created_at: string; expires_at: string; preview_json: string; receipt_json: string | null; error_json: string | null }
interface Cursor {
  kind: 'conversation' | 'event-before' | 'event-after'
  conversationId?: string
  updatedAt?: string
  id?: string
  sequence?: number
}

const DEFAULT_PAGE_SIZE = 50
const MAX_PAGE_SIZE = 100
const MAX_QUEUED_TURNS = 12
const MAX_QUEUE_WAIT_MS = 45_000

function parseJson<T>(value: string): T {
  return JSON.parse(value) as T
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>
    return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`).join(',')}}`
  }
  if (value === undefined) return 'null'
  return JSON.stringify(value)
}

function encodeCursor(value: Cursor): string {
  return Buffer.from(JSON.stringify(value)).toString('base64url')
}

function decodeCursor(cursor: string, kind: Cursor['kind'], conversationId?: string): Cursor {
  try {
    const value = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as Cursor
    if (value.kind !== kind || (conversationId && value.conversationId !== conversationId)) throw new Error('invalid_cursor')
    if (kind === 'conversation' && (!value.updatedAt || !value.id)) throw new Error('invalid_cursor')
    if (kind !== 'conversation' && (!Number.isSafeInteger(value.sequence) || (value.sequence ?? 0) < 0)) throw new Error('invalid_cursor')
    return value
  } catch {
    throw new Error('invalid_cursor')
  }
}

function parseCursor(cursor: string): Cursor {
  try {
    const value = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as Cursor
    if (!['conversation', 'event-before', 'event-after'].includes(value.kind)) throw new Error('invalid_cursor')
    if (value.kind === 'conversation' && (!value.updatedAt || !value.id)) throw new Error('invalid_cursor')
    if (value.kind !== 'conversation' && (!value.conversationId || !Number.isSafeInteger(value.sequence) || (value.sequence ?? 0) < 0)) throw new Error('invalid_cursor')
    return value
  } catch {
    throw new Error('invalid_cursor')
  }
}

function pageSize(limit: number | undefined): number {
  if (limit === undefined) return DEFAULT_PAGE_SIZE
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_PAGE_SIZE) throw new Error('invalid_limit')
  return limit
}

function toTurn(row: TurnRow): TurnView {
  return {
    id: row.id,
    conversationId: row.conversation_id,
    status: row.status,
    activity: row.activity,
    ...(row.error_json ? { error: parseJson<Record<string, unknown>>(row.error_json) } : {}),
  }
}

function toAction(row: ActionRow): ActionView {
  return actionView.parse({
    id: row.id,
    conversationId: row.conversation_id,
    type: parseJson<{ type: ActionView['type'] }>(row.spec_json).type,
    status: row.status,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    preview: parseJson<Record<string, unknown>>(row.preview_json),
    ...(row.receipt_json ? { receipt: parseJson<Record<string, unknown>>(row.receipt_json) } : {}),
    ...(row.error_json ? { error: parseJson<Record<string, unknown>>(row.error_json) } : {}),
  })
}

function toPhotoAction(row: PhotoActionRow): PhotoItemActionView {
  const preview = parseJson<Record<string, unknown>>(row.preview_json)
  return photoItemActionView.parse({
    id: row.id, conversationId: row.conversation_id,
    type: preview.operation === 'update_photo_item' ? 'update_photo_item' : 'create_photo_item', status: row.status,
    createdAt: row.created_at, expiresAt: row.expires_at, preview,
    ...(row.receipt_json ? { receipt: parseJson<Record<string, unknown>>(row.receipt_json) } : {}),
    ...(row.error_json ? { error: parseJson<Record<string, unknown>>(row.error_json) } : {}),
  })
}

function eventParts(rows: EventRow[]): AssistantEvent[] {
  return rows.map((row) => assistantEvent.parse({
    id: row.id,
    conversationId: row.conversation_id,
    ...(row.turn_id ? { turnId: row.turn_id } : {}),
    sequence: row.sequence,
    createdAt: row.created_at,
    part: parseJson<AssistantEventPart>(row.payload_json),
  }))
}

export function createAssistantRepository(db: Database.Database, clock: RepositoryClock): AssistantRepository {
  const conversationsSelect = `SELECT c.id, c.title, c.created_at, c.updated_at,
      (SELECT t.id FROM assistant_turns t WHERE t.conversation_id=c.id AND t.status IN ('queued','running') ORDER BY t.created_at LIMIT 1) AS active_turn_id,
      (SELECT pending.id FROM (
        SELECT a.id, a.created_at FROM assistant_actions a WHERE a.conversation_id=c.id AND a.status='pending'
        UNION ALL
        SELECT p.id, p.created_at FROM photo_item_actions p WHERE p.conversation_id=c.id AND p.status='pending'
      ) pending ORDER BY pending.created_at LIMIT 1) AS pending_action_id
    FROM assistant_conversations c`

  function getTurnRow(turnId: string): TurnRow | undefined {
    return db.prepare('SELECT id, conversation_id, status, activity, error_json FROM assistant_turns WHERE id=?').get(turnId) as TurnRow | undefined
  }

  function getPendingAction(conversationId: string, now: string): ActionRow | undefined {
    return db.prepare("SELECT id, conversation_id, turn_id, spec_json, status, created_at, expires_at, preview_json, receipt_json, error_json FROM assistant_actions WHERE conversation_id=? AND status='pending' AND expires_at>? ORDER BY created_at LIMIT 1")
      .get(conversationId, now) as ActionRow | undefined
  }

  function getPendingPhotoAction(conversationId: string, now: string): PhotoItemActionView | null {
    const row = db.prepare("SELECT id, conversation_id, status, created_at, expires_at, preview_json, receipt_json, error_json FROM photo_item_actions WHERE conversation_id=? AND status='pending' AND expires_at>? ORDER BY created_at LIMIT 1")
      .get(conversationId, now) as PhotoActionRow | undefined
    return row ? toPhotoAction(row) : null
  }

  function appendEvent(conversationId: string, turnId: string | null, part: AssistantEventPart, createdAt = clock.now()): void {
    const sequence = (db.prepare('SELECT COALESCE(MAX(sequence), 0) + 1 AS sequence FROM assistant_events WHERE conversation_id=?')
      .get(conversationId) as { sequence: number }).sequence
    const toolCallId = part.type === 'tool_call' || part.type === 'tool_result' ? part.toolCallId : null
    db.prepare('INSERT INTO assistant_events (id, conversation_id, turn_id, sequence, type, tool_call_id, payload_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(randomUUID(), conversationId, turnId, sequence, part.type, toolCallId, stableJson(part), createdAt)
  }

  function createCompletedPhotoSearchTurn(conversationId: string, searchId: string, now: string): string {
    const id = randomUUID()
    const input = { kind: 'continued_photo_search', searchId }
    const clientRequestId = `continued-photo-search:${searchId}`
    const requestHash = createHash('sha256').update(stableJson(input)).digest('hex')
    db.prepare(`INSERT INTO assistant_turns (id, conversation_id, client_request_id, request_hash, input_json, status, activity, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, 'completed', NULL, ?, ?)`).run(id, conversationId, clientRequestId, requestHash, stableJson(input), now, now)
    return id
  }

  function linkLegacyChooseEvents(conversationId: string, now: string): void {
    const events = db.prepare("SELECT id, payload_json FROM assistant_events WHERE conversation_id=? AND type='photo_search' AND turn_id IS NULL ORDER BY sequence")
      .all(conversationId) as { id: string; payload_json: string }[]
    for (const event of events) {
      let part: AssistantEventPart
      try { part = assistantEventPart.parse(JSON.parse(event.payload_json)) }
      catch { continue }
      if (part.type !== 'photo_search' || part.state !== 'choose') continue
      const photoSearchPart = part
      let searchId = photoSearchPart.searchId
      if (!searchId) {
        if (!photoSearchPart.photoIds.length || new Set(photoSearchPart.photoIds).size !== photoSearchPart.photoIds.length) continue
        const ownedPhotoIds = new Set((db.prepare('SELECT photo_id FROM assistant_conversation_photos WHERE conversation_id=?')
          .all(conversationId) as { photo_id: string }[]).map(({ photo_id }) => photo_id))
        if (photoSearchPart.photoIds.some((photoId) => !ownedPhotoIds.has(photoId))) continue
        const linkedSearches = db.prepare('SELECT id, description FROM photo_searches WHERE continued_conversation_id=? AND description IS NOT NULL')
          .all(conversationId) as { id: string; description: string }[]
        const candidates = linkedSearches.filter((search) => {
          try {
            const description = JSON.parse(search.description) as { candidates?: unknown }
            if (!Array.isArray(description.candidates) || stableJson(description.candidates) !== stableJson(photoSearchPart.candidates)) return false
            const attachedPhotoIds = (db.prepare('SELECT photo_id FROM photo_search_attachments WHERE search_id=? ORDER BY position')
              .all(search.id) as { photo_id: string }[]).map(({ photo_id }) => photo_id)
            return !attachedPhotoIds.length || stableJson(attachedPhotoIds) === stableJson(photoSearchPart.photoIds)
          } catch { return false }
        })
        if (candidates.length !== 1) continue
        searchId = candidates[0]!.id
        const recoveredPart = assistantEventPart.parse({ ...photoSearchPart, searchId })
        db.prepare('UPDATE assistant_events SET payload_json=? WHERE id=? AND conversation_id=? AND turn_id IS NULL')
          .run(stableJson(recoveredPart), event.id, conversationId)
      }
      const source = db.prepare('SELECT continued_conversation_id FROM photo_searches WHERE id=?').get(searchId) as { continued_conversation_id: string | null } | undefined
      if (source?.continued_conversation_id !== conversationId) continue
      const turnId = createCompletedPhotoSearchTurn(conversationId, searchId, now)
      db.prepare('UPDATE assistant_events SET turn_id=? WHERE id=? AND conversation_id=? AND turn_id IS NULL').run(turnId, event.id, conversationId)
    }
  }

  function toSummary(row: ConversationRow): ConversationSummary {
    return conversationSummary.parse({
      id: row.id, title: row.title, createdAt: row.created_at, updatedAt: row.updated_at,
      activeTurnId: row.active_turn_id, pendingActionId: row.pending_action_id,
    })
  }

  function expirePendingAction(action: ActionRow, now: string): void {
    const changed = db.prepare("UPDATE assistant_actions SET status='expired', updated_at=? WHERE id=? AND status='pending' AND expires_at<=?").run(now, action.id, now)
    if (!changed.changes) return
    db.prepare("UPDATE assistant_turns SET status='completed', activity=NULL, updated_at=? WHERE id=? AND status='awaiting_confirmation'").run(now, action.turn_id)
    appendEvent(action.conversation_id, action.turn_id, {
      type: 'notice', code: 'action_expired', text: 'Срок подтверждения истёк. Подготовьте изменение заново.',
    })
    db.prepare('UPDATE assistant_conversations SET updated_at=? WHERE id=?').run(now, action.conversation_id)
  }

  function expirePendingConfirmations(conversationId: string, now: string): void {
    const actions = db.prepare("SELECT id, conversation_id, turn_id, spec_json, status, created_at, expires_at, preview_json, receipt_json, error_json FROM assistant_actions WHERE conversation_id=? AND status='pending' AND expires_at<=? ORDER BY created_at")
      .all(conversationId, now) as ActionRow[]
    for (const action of actions) expirePendingAction(action, now)

    const photoActions = db.prepare("SELECT id, conversation_id, status, created_at, expires_at, preview_json, receipt_json, error_json FROM photo_item_actions WHERE conversation_id=? AND status='pending' AND expires_at<=? ORDER BY created_at")
      .all(conversationId, now) as PhotoActionRow[]
    for (const action of photoActions) {
      const changed = db.prepare("UPDATE photo_item_actions SET status='expired', receipt_json=?, error_json=?, updated_at=? WHERE id=? AND status='pending' AND expires_at<=?")
        .run(stableJson({ decision: 'expired' }), stableJson({ code: 'action_expired', message: 'Срок подтверждения истёк. Подготовьте изменение заново.' }), now, action.id, now)
      if (!changed.changes) continue
      const current = db.prepare('SELECT id, conversation_id, status, created_at, expires_at, preview_json, receipt_json, error_json FROM photo_item_actions WHERE id=?').get(action.id) as PhotoActionRow
      appendEvent(conversationId, null, { type: 'action', actionId: action.id, state: toPhotoAction(current) })
      db.prepare('UPDATE assistant_conversations SET updated_at=? WHERE id=?').run(now, conversationId)
    }
  }

  function expireQueuedTurns(): number {
    const now = clock.now()
    const cutoff = new Date(Date.parse(now) - MAX_QUEUE_WAIT_MS).toISOString()
    const run = db.transaction(() => {
      const expired = db.prepare("SELECT id, conversation_id FROM assistant_turns WHERE status='queued' AND created_at<=? ORDER BY created_at, id")
        .all(cutoff) as { id: string; conversation_id: string }[]
      for (const row of expired) {
        const changed = db.prepare("UPDATE assistant_turns SET status='failed', activity=NULL, error_json=?, updated_at=? WHERE id=? AND status='queued'")
          .run(stableJson({ code: 'queue_timeout' }), now, row.id).changes
        if (!changed) continue
        appendEvent(row.conversation_id, row.id, { type: 'notice', code: 'queue_timeout', text: 'Помощник долго ждал свободного места в очереди. Отправьте сообщение ещё раз.' })
        db.prepare('UPDATE assistant_conversations SET updated_at=? WHERE id=?').run(now, row.conversation_id)
      }
      return expired.length
    }).immediate()
    return run
  }

  return {
    createConversation() {
      const id = randomUUID()
      const now = clock.now()
      db.prepare('INSERT INTO assistant_conversations (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)')
        .run(id, 'Новый диалог', now, now)
      return toSummary(db.prepare(`${conversationsSelect} WHERE c.id=?`).get(id) as ConversationRow)
    },
    createConversationFromPhotoSearch(part) {
      const validated = assistantEventPart.parse(part)
      if (validated.type !== 'photo_search') throw new Error('invalid_photo_search_event')
      const id = randomUUID()
      const now = clock.now()
      const selected = validated.candidates.find((candidate) => candidate.id === validated.selectedId)
      const titleText = selected?.name ?? validated.question ?? 'Поиск по фото'
      const title = `Поиск по фото: ${Array.from(titleText).slice(0, 42).join('')}`
      db.transaction(() => {
        db.prepare('INSERT INTO assistant_conversations (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)')
          .run(id, title, now, now)
        const turnId = createCompletedPhotoSearchTurn(id, validated.searchId ?? randomUUID(), now)
        appendEvent(id, turnId, validated, now)
      }).immediate()
      return toSummary(db.prepare(`${conversationsSelect} WHERE c.id=?`).get(id) as ConversationRow)
    },
    listConversations(page = {}) {
      const limit = pageSize(page.limit)
      const values: unknown[] = []
      let where = ''
      if (page.cursor) {
        const cursor = decodeCursor(page.cursor, 'conversation')
        where = 'WHERE c.updated_at < ? OR (c.updated_at = ? AND c.id < ?)'
        values.push(cursor.updatedAt, cursor.updatedAt, cursor.id)
      }
      const rows = db.prepare(`${conversationsSelect} ${where} ORDER BY c.updated_at DESC, c.id DESC LIMIT ?`)
        .all(...values, limit + 1) as ConversationRow[]
      const items = rows.slice(0, limit).map(toSummary)
      const last = items.at(-1)
      return {
        items,
        nextCursor: rows.length > limit && last ? encodeCursor({ kind: 'conversation', updatedAt: last.updatedAt, id: last.id }) : null,
      }
    },
    getConversation(id, page = {}) {
      const now = clock.now()
      db.transaction(() => {
        expirePendingConfirmations(id, now)
        linkLegacyChooseEvents(id, now)
      }).immediate()
      const row = db.prepare(`${conversationsSelect} WHERE c.id=?`).get(id) as ConversationRow | undefined
      if (!row) return null
      const limit = pageSize(page.limit)
      if (page.cursor && page.afterSequence !== undefined) throw new Error('invalid_cursor')
      let events: AssistantEvent[]
      let nextCursor: string | null = null
      if (page.afterSequence !== undefined) {
        if (!Number.isSafeInteger(page.afterSequence) || page.afterSequence < 0) throw new Error('invalid_cursor')
        const rows = db.prepare('SELECT id, conversation_id, turn_id, sequence, payload_json, created_at FROM assistant_events WHERE conversation_id=? AND sequence>? ORDER BY sequence ASC LIMIT ?')
          .all(id, page.afterSequence, limit + 1) as EventRow[]
        const more = rows.length > limit
        events = eventParts(rows.slice(0, limit))
        const last = events.at(-1)
        if (more && last) nextCursor = encodeCursor({ kind: 'event-after', conversationId: id, sequence: last.sequence })
      } else {
        const cursor = page.cursor ? parseCursor(page.cursor) : undefined
        if (cursor?.kind === 'conversation' || (cursor && cursor.conversationId !== id)) throw new Error('invalid_cursor')
        if (cursor?.kind === 'event-after') {
          const rows = db.prepare('SELECT id, conversation_id, turn_id, sequence, payload_json, created_at FROM assistant_events WHERE conversation_id=? AND sequence>? ORDER BY sequence ASC LIMIT ?')
            .all(id, cursor.sequence, limit + 1) as EventRow[]
          const more = rows.length > limit
          events = eventParts(rows.slice(0, limit))
          const last = events.at(-1)
          if (more && last) nextCursor = encodeCursor({ kind: 'event-after', conversationId: id, sequence: last.sequence })
        } else {
          const beforeSequence = cursor?.kind === 'event-before' ? cursor.sequence : undefined
          const rows = db.prepare(`SELECT id, conversation_id, turn_id, sequence, payload_json, created_at FROM assistant_events
            WHERE conversation_id=? ${beforeSequence === undefined ? '' : 'AND sequence<?'} ORDER BY sequence DESC LIMIT ?`)
            .all(...(beforeSequence === undefined ? [id, limit + 1] : [id, beforeSequence, limit + 1])) as EventRow[]
          const more = rows.length > limit
          events = eventParts(rows.slice(0, limit).reverse())
          const first = events[0]
          if (more && first) nextCursor = encodeCursor({ kind: 'event-before', conversationId: id, sequence: first.sequence })
        }
      }
      const activeTurnRow = row.active_turn_id ? getTurnRow(row.active_turn_id) : undefined
      const activeTurn = activeTurnRow ? toTurn(activeTurnRow) : null
      const actionRow = row.pending_action_id ? db.prepare('SELECT id, conversation_id, turn_id, spec_json, status, created_at, expires_at, preview_json, receipt_json, error_json FROM assistant_actions WHERE id=?').get(row.pending_action_id) as ActionRow | undefined : undefined
      const photoActionRow = !actionRow && row.pending_action_id ? db.prepare('SELECT id, conversation_id, status, created_at, expires_at, preview_json, receipt_json, error_json FROM photo_item_actions WHERE id=?').get(row.pending_action_id) as PhotoActionRow | undefined : undefined
      return {
        conversation: toSummary(row), events, nextCursor: nextCursor ?? null,
        activeTurn: activeTurn ?? null,
        pendingAction: actionRow ? toAction(actionRow) : photoActionRow ? toPhotoAction(photoActionRow) : null,
      }
    },
    getContext(conversationId, turnId, maxTurns) {
      const current = db.prepare('SELECT conversation_id FROM assistant_turns WHERE id=?').get(turnId) as { conversation_id: string } | undefined
      if (!current || current.conversation_id !== conversationId) throw new Error('turn_not_found')
      const count = Number.isSafeInteger(maxTurns) ? Math.max(0, Math.min(100, maxTurns)) : 0
      const turnRows = db.prepare(`SELECT t.id, MAX(e.sequence) AS last_sequence FROM assistant_turns t LEFT JOIN assistant_events e ON e.turn_id=t.id
        WHERE t.conversation_id=? AND t.status='completed' AND t.id<>?
        GROUP BY t.id ORDER BY MAX(e.sequence) DESC LIMIT ?`).all(conversationId, turnId, count) as { id: string; last_sequence: number }[]
      const historyGroups = turnRows.map(({ id: completedTurnId, last_sequence }) => ({ lastSequence: last_sequence, events: (() => {
        const events = db.prepare('SELECT id, conversation_id, turn_id, sequence, payload_json, created_at FROM assistant_events WHERE turn_id=? ORDER BY sequence')
          .all(completedTurnId) as EventRow[]
        const parsed = eventParts(events)
        const calls = new Set(parsed.filter(({ part }) => part.type === 'tool_call').map(({ part }) => part.type === 'tool_call' ? part.toolCallId : ''))
        const results = new Set(parsed.filter(({ part }) => part.type === 'tool_result').map(({ part }) => part.type === 'tool_result' ? part.toolCallId : ''))
        return parsed.filter(({ part }) => {
          if (part.type === 'tool_call' || part.type === 'tool_result') return calls.has(part.toolCallId) && results.has(part.toolCallId)
          return true
        })
      })() }))
      const detachedPhotoSearches = db.prepare("SELECT id, conversation_id, turn_id, sequence, payload_json, created_at FROM assistant_events WHERE conversation_id=? AND turn_id IS NULL AND type='photo_search' ORDER BY sequence DESC LIMIT ?")
        .all(conversationId, count) as EventRow[]
      historyGroups.push(...detachedPhotoSearches.map((row) => ({ lastSequence: row.sequence, events: eventParts([row]) })))
      historyGroups.sort((a, b) => a.lastSequence - b.lastSequence)
      const completedTurns = (count ? historyGroups.slice(-count) : []).map(({ events }) => events)
      const currentEvents = db.prepare('SELECT id, conversation_id, turn_id, sequence, payload_json, created_at FROM assistant_events WHERE turn_id=? ORDER BY sequence')
        .all(turnId) as EventRow[]
      const currentParts = eventParts(currentEvents).map(({ part }) => part)
      const currentUser = currentParts.find((part) => part.type === 'user_message' || part.type === 'photo_message')
      const currentPhotoMessage = currentParts.find((part) => part.type === 'photo_message')
      const currentPhotoSelection = currentParts.find((part) => part.type === 'photo_selection')
      const currentTurn = db.prepare('SELECT input_json FROM assistant_turns WHERE id=?').get(turnId) as { input_json: string } | undefined
      const currentInput = currentTurn ? parseJson<Record<string, unknown>>(currentTurn.input_json) : {}
      const action = db.prepare(`SELECT id, conversation_id, turn_id, spec_json, status, created_at, expires_at, preview_json, receipt_json, error_json
        FROM assistant_actions WHERE conversation_id=? ORDER BY created_at DESC, id DESC LIMIT 1`).get(conversationId) as ActionRow | undefined
      return {
        completedTurns,
        currentUserText: currentUser && (currentUser.type === 'user_message' || currentUser.type === 'photo_message') ? currentUser.text : '',
        currentAction: action ? toAction(action) : null,
        currentPhotoMessage: currentPhotoMessage?.type === 'photo_message' ? currentPhotoMessage : null,
        currentPhotoSelection: currentPhotoSelection?.type === 'photo_selection' && typeof currentInput.searchId === 'string'
          ? { ...currentPhotoSelection, searchId: currentInput.searchId }
          : null,
      }
    },
    conversationExists(id) {
      return Boolean(db.prepare('SELECT 1 FROM assistant_conversations WHERE id=?').get(id))
    },
    getConversationPhotoFileName(conversationId, photoId) {
      const row = db.prepare('SELECT f.file_name FROM assistant_conversation_photos a JOIN photo_search_files f ON f.id=a.photo_id WHERE a.conversation_id=? AND a.photo_id=?')
        .get(conversationId, photoId) as { file_name: string } | undefined
      return row?.file_name ?? null
    },
    deleteConversation(id) {
      return db.transaction((): 'deleted' | 'not_found' | 'busy' | 'pending_confirmation' => {
        if (!db.prepare('SELECT 1 FROM assistant_conversations WHERE id=?').get(id)) return 'not_found'
        const now = clock.now()
        expirePendingConfirmations(id, now)
        if (db.prepare("SELECT 1 FROM assistant_turns WHERE conversation_id=? AND status IN ('queued','running') LIMIT 1").get(id)) return 'busy'
        if (db.prepare("SELECT 1 FROM assistant_actions WHERE conversation_id=? AND status='pending' AND expires_at>? LIMIT 1").get(id, now)) return 'pending_confirmation'
        if (getPendingPhotoAction(id, now)) return 'pending_confirmation'
        db.prepare('DELETE FROM photo_item_actions WHERE conversation_id=?').run(id)
        db.prepare('DELETE FROM photo_searches WHERE continued_conversation_id=?').run(id)
        db.prepare('DELETE FROM assistant_conversations WHERE id=?').run(id)
        return 'deleted'
      }).immediate()
    },
    enqueueMessage(id, input, beforeAccept) {
      const run = db.transaction((): EnqueueResult => {
        const conversation = db.prepare('SELECT id, title FROM assistant_conversations WHERE id=?').get(id) as { id: string; title: string } | undefined
        if (!conversation) throw new Error('conversation_not_found')
        const now = clock.now()
        expirePendingConfirmations(id, now)
        const requestHash = createHash('sha256').update(stableJson(input)).digest('hex')
        const existing = db.prepare('SELECT id, conversation_id, status, activity, error_json, request_hash FROM assistant_turns WHERE conversation_id=? AND client_request_id=?')
          .get(id, input.clientRequestId) as (TurnRow & { request_hash: string }) | undefined
        if (existing) {
          return existing.request_hash === requestHash
            ? { kind: 'replayed', turn: toTurn(existing) }
            : { kind: 'blocked', code: 'idempotency_conflict' }
        }
        const pending = getPendingAction(id, now)
        if (pending) return { kind: 'blocked', code: 'pending_confirmation', action: toAction(pending) }
        const pendingPhotoAction = getPendingPhotoAction(id, now)
        if (pendingPhotoAction) return { kind: 'blocked', code: 'pending_confirmation', action: pendingPhotoAction }
        const active = db.prepare("SELECT id FROM assistant_turns WHERE conversation_id=? AND status IN ('queued','running') LIMIT 1").get(id)
        if (active) return { kind: 'blocked', code: 'conversation_busy' }
        const queued = (db.prepare("SELECT COUNT(*) AS count FROM assistant_turns WHERE status='queued'").get() as { count: number }).count
        if (queued >= MAX_QUEUED_TURNS) return { kind: 'blocked', code: 'queue_full' }
        const admission = beforeAccept?.()
        if (admission && !admission.allowed) return { kind: 'blocked', code: 'request_limit', resetAt: admission.resetAt }

        const turnId = randomUUID()
        db.prepare(`INSERT INTO assistant_turns (id, conversation_id, client_request_id, request_hash, input_json, status, activity, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, 'queued', NULL, ?, ?)`)
          .run(turnId, id, input.clientRequestId, requestHash, stableJson(input), now, now)
        appendEvent(id, turnId, { type: 'user_message', text: input.text, clientRequestId: input.clientRequestId })
        const title = conversation.title === 'Новый диалог' ? Array.from(input.text).slice(0, 60).join('') : conversation.title
        db.prepare('UPDATE assistant_conversations SET title=?, updated_at=? WHERE id=?').run(title, now, id)
        return { kind: 'accepted', turn: toTurn(getTurnRow(turnId)!) }
      }).immediate()
      return run
    },
    enqueuePhotoMessage(id, input, beforeAccept) {
      const requestHash = createHash('sha256').update(stableJson({ kind: 'photo_message', text: input.text, digest: input.digest })).digest('hex')
      const run = db.transaction((): EnqueueResult => {
        const conversation = db.prepare('SELECT id, title FROM assistant_conversations WHERE id=?').get(id) as { id: string; title: string } | undefined
        if (!conversation) throw new Error('conversation_not_found')
        const now = clock.now()
        const search = db.prepare('SELECT digest, continued_conversation_id AS conversationId FROM photo_searches WHERE id=?')
          .get(input.searchId) as { digest: string; conversationId: string | null } | undefined
        if (!search || search.conversationId !== id || search.digest !== input.digest || input.photoIds.length < 1 || input.photoIds.length > 3 || new Set(input.photoIds).size !== input.photoIds.length) throw new Error('photo_message_attachment_mismatch')
        const placeholders = input.photoIds.map(() => '?').join(',')
        const attached = db.prepare(`SELECT photo_id FROM assistant_conversation_photos WHERE conversation_id=? AND photo_id IN (${placeholders})`)
          .all(id, ...input.photoIds) as { photo_id: string }[]
        if (attached.length !== input.photoIds.length) throw new Error('photo_message_attachment_mismatch')
        const existing = db.prepare('SELECT id, conversation_id, status, activity, error_json, request_hash FROM assistant_turns WHERE conversation_id=? AND client_request_id=?')
          .get(id, input.clientRequestId) as (TurnRow & { request_hash: string }) | undefined
        if (existing) return existing.request_hash === requestHash
          ? { kind: 'replayed', turn: toTurn(existing) }
          : { kind: 'blocked', code: 'idempotency_conflict' }
        expirePendingConfirmations(id, now)
        const pending = getPendingAction(id, now)
        if (pending) return { kind: 'blocked', code: 'pending_confirmation', action: toAction(pending) }
        const pendingPhotoAction = getPendingPhotoAction(id, now)
        if (pendingPhotoAction) return { kind: 'blocked', code: 'pending_confirmation', action: pendingPhotoAction }
        if (db.prepare("SELECT id FROM assistant_turns WHERE conversation_id=? AND status IN ('queued','running') LIMIT 1").get(id)) return { kind: 'blocked', code: 'conversation_busy' }
        const queued = (db.prepare("SELECT COUNT(*) AS count FROM assistant_turns WHERE status='queued'").get() as { count: number }).count
        if (queued >= MAX_QUEUED_TURNS) return { kind: 'blocked', code: 'queue_full' }
        const admission = beforeAccept?.()
        if (admission && !admission.allowed) return { kind: 'blocked', code: 'request_limit', resetAt: admission.resetAt }

        const turnId = randomUUID()
        const normalizedText = input.text.trim()
        const titleText = normalizedText || 'Поиск по фото'
        db.prepare(`INSERT INTO assistant_turns (id, conversation_id, client_request_id, request_hash, input_json, status, activity, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, 'queued', NULL, ?, ?)`).run(turnId, id, input.clientRequestId, requestHash,
          stableJson({ kind: 'photo_message', searchId: input.searchId, photoIds: input.photoIds, text: normalizedText }), now, now)
        appendEvent(id, turnId, { type: 'photo_message', searchId: input.searchId, photoIds: input.photoIds, text: normalizedText, clientRequestId: input.clientRequestId })
        const title = conversation.title === 'Новый диалог' ? Array.from(titleText).slice(0, 60).join('') : conversation.title
        db.prepare('UPDATE assistant_conversations SET title=?, updated_at=? WHERE id=?').run(title, now, id)
        return { kind: 'accepted', turn: toTurn(getTurnRow(turnId)!) }
      }).immediate()
      return run
    },
    enqueuePhotoSelection(id, sourceTurnId, input) {
      const run = db.transaction((): EnqueueResult | { kind: 'invalid_selection' } => {
        const conversation = db.prepare('SELECT id FROM assistant_conversations WHERE id=?').get(id) as { id: string } | undefined
        if (!conversation) throw new Error('conversation_not_found')
        const source = db.prepare('SELECT conversation_id FROM assistant_turns WHERE id=?').get(sourceTurnId) as { conversation_id: string } | undefined
        if (!source || source.conversation_id !== id) return { kind: 'invalid_selection' }
        const sourceEventRow = db.prepare("SELECT id, conversation_id, turn_id, sequence, payload_json, created_at FROM assistant_events WHERE turn_id=? AND type='photo_search' ORDER BY sequence DESC LIMIT 1")
          .get(sourceTurnId) as EventRow | undefined
        const sourcePart = sourceEventRow ? eventParts([sourceEventRow])[0]?.part : null
        if (sourcePart?.type !== 'photo_search' || !sourcePart.searchId || sourcePart.state !== 'choose' || !sourcePart.candidates.some(({ id: candidateId }) => candidateId === input.candidateId)) return { kind: 'invalid_selection' }
        const requestHash = createHash('sha256').update(stableJson({ kind: 'photo_selection', sourceTurnId, candidateId: input.candidateId, query: input.query ?? null })).digest('hex')
        const existing = db.prepare('SELECT id, conversation_id, status, activity, error_json, request_hash FROM assistant_turns WHERE conversation_id=? AND client_request_id=?')
          .get(id, input.clientRequestId) as (TurnRow & { request_hash: string }) | undefined
        if (existing) return existing.request_hash === requestHash
          ? { kind: 'replayed', turn: toTurn(existing) }
          : { kind: 'blocked', code: 'idempotency_conflict' }
        const now = clock.now()
        expirePendingConfirmations(id, now)
        const pending = getPendingAction(id, now)
        if (pending) return { kind: 'blocked', code: 'pending_confirmation', action: toAction(pending) }
        const pendingPhotoAction = getPendingPhotoAction(id, now)
        if (pendingPhotoAction) return { kind: 'blocked', code: 'pending_confirmation', action: pendingPhotoAction }
        if (db.prepare("SELECT id FROM assistant_turns WHERE conversation_id=? AND status IN ('queued','running') LIMIT 1").get(id)) return { kind: 'blocked', code: 'conversation_busy' }
        const queued = (db.prepare("SELECT COUNT(*) AS count FROM assistant_turns WHERE status='queued'").get() as { count: number }).count
        if (queued >= MAX_QUEUED_TURNS) return { kind: 'blocked', code: 'queue_full' }
        const turnId = randomUUID()
        const query = input.query?.trim() || null
        db.prepare(`INSERT INTO assistant_turns (id, conversation_id, client_request_id, request_hash, input_json, status, activity, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, 'queued', NULL, ?, ?)`).run(turnId, id, input.clientRequestId, requestHash,
          stableJson({ kind: 'photo_selection', searchId: sourcePart.searchId, sourceTurnId, candidateId: input.candidateId, query }), now, now)
        appendEvent(id, turnId, { type: 'photo_selection', sourceTurnId, candidateId: input.candidateId, query, clientRequestId: input.clientRequestId })
        db.prepare('UPDATE assistant_conversations SET updated_at=? WHERE id=?').run(now, id)
        return { kind: 'accepted', turn: toTurn(getTurnRow(turnId)!) }
      }).immediate()
      return run
    },
    getPhotoSearchEvent(conversationId, turnId) {
      const row = db.prepare("SELECT id, conversation_id, turn_id, sequence, payload_json, created_at FROM assistant_events WHERE conversation_id=? AND turn_id=? AND type='photo_search' ORDER BY sequence DESC LIMIT 1")
        .get(conversationId, turnId) as EventRow | undefined
      const part = row ? eventParts([row])[0]?.part : null
      return part?.type === 'photo_search' ? part : null
    },
    getTurn(id) {
      const row = getTurnRow(id)
      return row ? toTurn(row) : null
    },
    expireQueuedTurns,
    claimTurn() {
      const run = db.transaction(() => {
        const now = clock.now()
        const row = db.prepare("SELECT id FROM assistant_turns WHERE status='queued' ORDER BY created_at, id LIMIT 1").get() as { id: string } | undefined
        if (!row) return null
        const changed = db.prepare("UPDATE assistant_turns SET status='running', updated_at=? WHERE id=? AND status='queued'").run(now, row.id).changes
        return changed ? toTurn(getTurnRow(row.id)!) : null
      }).immediate()
      return run
    },
    appendEvents(turnId, parts) {
      db.transaction(() => {
        const turn = getTurnRow(turnId)
        if (!turn) throw new Error('turn_not_found')
        for (const rawPart of parts) {
          const part = assistantEventPart.parse(rawPart)
          const toolCallId = part.type === 'tool_call' || part.type === 'tool_result' ? part.toolCallId : null
          if (toolCallId) {
            const existing = db.prepare('SELECT payload_json FROM assistant_events WHERE turn_id=? AND type=? AND tool_call_id=?')
              .get(turnId, part.type, toolCallId) as { payload_json: string } | undefined
            if (existing) {
              if (existing.payload_json !== stableJson(part)) throw new Error('event_conflict')
              continue
            }
          }
          appendEvent(turn.conversation_id, turnId, part)
        }
        db.prepare('UPDATE assistant_conversations SET updated_at=? WHERE id=?').run(clock.now(), turn.conversation_id)
      }).immediate()
    },
    appendConversationEvent(conversationId, part) {
      const validated = assistantEventPart.parse(part)
      if (!db.prepare('SELECT 1 FROM assistant_conversations WHERE id=?').get(conversationId)) throw new Error('conversation_not_found')
      appendEvent(conversationId, null, validated)
      db.prepare('UPDATE assistant_conversations SET updated_at=? WHERE id=?').run(clock.now(), conversationId)
    },
    finishTurn(id, status, error) {
      if (status === 'queued' || status === 'running') throw new Error('invalid_finish_status')
      const run = db.transaction(() => {
        const current = getTurnRow(id)
        if (!current) throw new Error('turn_not_found')
        if (!['queued', 'running', 'awaiting_confirmation'].includes(current.status)) {
          if (current.status === status) return
          throw new Error('turn_not_active')
        }
        db.prepare('UPDATE assistant_turns SET status=?, activity=NULL, error_json=?, updated_at=? WHERE id=?')
          .run(status, error ? stableJson(error) : null, clock.now(), id)
        db.prepare('UPDATE assistant_conversations SET updated_at=? WHERE id=?').run(clock.now(), current.conversation_id)
      })
      run()
    },
    recoverInterruptedTurns() {
      const run = db.transaction(() => {
        const rows = db.prepare("SELECT id, conversation_id FROM assistant_turns WHERE status='running' ORDER BY created_at").all() as { id: string; conversation_id: string }[]
        const now = clock.now()
        for (const row of rows) {
          expirePendingConfirmations(row.conversation_id, now)
          const pending = getPendingAction(row.conversation_id, now)
          if (pending) {
            db.prepare("UPDATE assistant_turns SET status='awaiting_confirmation', activity=NULL, updated_at=? WHERE id=?").run(now, row.id)
            continue
          }
          db.prepare("UPDATE assistant_turns SET status='interrupted', activity=NULL, error_json=?, updated_at=? WHERE id=?")
            .run(stableJson({ code: 'server_restarted' }), now, row.id)
          appendEvent(row.conversation_id, row.id, {
            type: 'notice', code: 'turn_interrupted', text: 'Сервер перезапустился до завершения этого хода. Отправьте сообщение ещё раз, чтобы продолжить.',
          })
          db.prepare('UPDATE assistant_conversations SET updated_at=? WHERE id=?').run(now, row.conversation_id)
        }
        return rows.length
      }).immediate()
      return run
    },
  }
}
