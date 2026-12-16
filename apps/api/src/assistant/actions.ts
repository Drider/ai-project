import { randomUUID } from 'node:crypto'
import type Database from 'better-sqlite3'
import { actionSpec, actionView, assistantEventPart, type ActionSpec, type ActionView } from '@gde/contracts'
import type { InventoryService, DependencyRevision } from '../inventory/service.ts'
import type { AssistantRepository } from './repository.ts'

const ACTION_TTL_MS = 30 * 60_000

export interface ActionClock { now(): string }
export interface ActionService {
  prepare(conversationId: string, turnId: string, toolCallId: string, spec: ActionSpec): ActionView
  decide(conversationId: string, actionId: string, decision: 'confirm' | 'reject'): ActionView | null
  get(conversationId: string, actionId: string): ActionView | null
}

interface ActionRow {
  id: string; conversation_id: string; turn_id: string; tool_call_id: string; spec_json: string
  dependencies_json: string; preview_json: string; status: ActionView['status']; expires_at: string
  receipt_json: string | null; error_json: string | null; created_at: string
}
type ActionPreview =
  | { operation: 'create_place'; name: string; location: string; hint: string | null }
  | { operation: 'update_place'; place: { id: number; name: string; location: string }; changes: Record<string, unknown>; after: { name: string; location: string; hint: string | null } }
  | { operation: 'add_items'; place: { id: number; name: string; location: string }; items: Array<{ name: string; details: string | null }> }
  | { operation: 'update_item'; item: { id: number; name: string; details: string | null }; place: { id: number; name: string; location: string }; changes: Record<string, unknown> }
  | { operation: 'move_item'; item: { id: number; name: string; details: string | null }; from: { id: number; name: string; location: string }; to: { id: number; name: string; location: string } }

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>
    return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`).join(',')}}`
  }
  if (value === undefined) return 'null'
  return JSON.stringify(value)
}

function parseJson<T>(value: string): T { return JSON.parse(value) as T }

function actionViewFromRow(row: ActionRow): ActionView {
  const spec = actionSpec.parse(parseJson<ActionSpec>(row.spec_json))
  return actionView.parse({
    id: row.id,
    conversationId: row.conversation_id,
    type: spec.type,
    status: row.status,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    preview: parseJson<Record<string, unknown>>(row.preview_json),
    ...(row.receipt_json ? { receipt: parseJson<Record<string, unknown>>(row.receipt_json) } : {}),
    ...(row.error_json ? { error: parseJson<Record<string, unknown>>(row.error_json) } : {}),
  })
}

export function createActionService(options: {
  db: Database.Database
  inventory: InventoryService
  repository: AssistantRepository
  clock: ActionClock
}): ActionService {
  const { db, inventory, repository, clock } = options

  function getRow(conversationId: string, actionId: string): ActionRow | undefined {
    return db.prepare(`SELECT id, conversation_id, turn_id, tool_call_id, spec_json, dependencies_json,
      preview_json, status, expires_at, receipt_json, error_json, created_at
      FROM assistant_actions WHERE conversation_id=? AND id=?`).get(conversationId, actionId) as ActionRow | undefined
  }

  function makePreview(spec: ActionSpec): { preview: ActionPreview; dependencies: DependencyRevision[] } {
    const dependencies = inventory.snapshot(spec)
    switch (spec.type) {
      case 'create_place':
        return { dependencies, preview: { operation: spec.type, name: spec.input.name, location: spec.input.location, hint: spec.input.hint } }
      case 'update_place': {
        const place = inventory.getPlaceVersioned(spec.input.placeId)
        if (!place) throw new Error('not_found')
        return {
          dependencies,
          preview: {
            operation: spec.type,
            place: { id: place.id, name: place.name, location: place.location },
            changes: { ...spec.input.patch },
            after: { name: spec.input.patch.name ?? place.name, location: spec.input.patch.location ?? place.location, hint: spec.input.patch.hint === undefined ? place.hint : spec.input.patch.hint },
          },
        }
      }
      case 'add_items': {
        const place = inventory.getPlaceVersioned(spec.input.placeId)
        if (!place) throw new Error('not_found')
        return {
          dependencies,
          preview: {
            operation: spec.type,
            place: { id: place.id, name: place.name, location: place.location },
            items: spec.input.items.map(({ name, details }) => ({ name, details })),
          },
        }
      }
      case 'update_item': {
        const item = inventory.getItemVersioned(spec.input.itemId)
        if (!item) throw new Error('not_found')
        const place = inventory.getPlaceVersioned(item.placeId)
        if (!place) throw new Error('not_found')
        return {
          dependencies,
          preview: {
            operation: spec.type,
            item: { id: item.id, name: item.name, details: item.details },
            place: { id: place.id, name: place.name, location: place.location },
            changes: { ...spec.input.patch },
          },
        }
      }
      case 'move_item': {
        const item = inventory.getItemVersioned(spec.input.itemId)
        const target = inventory.getPlaceVersioned(spec.input.targetPlaceId)
        const source = item ? inventory.getPlaceVersioned(item.placeId) : null
        if (!item || !source || !target) throw new Error('not_found')
        return {
          dependencies,
          preview: {
            operation: spec.type,
            item: { id: item.id, name: item.name, details: item.details },
            from: { id: source.id, name: source.name, location: source.location },
            to: { id: target.id, name: target.name, location: target.location },
          },
        }
      }
    }
  }

  function updateFinal(
    row: ActionRow,
    status: ActionView['status'],
    receipt: Record<string, unknown> | null,
    error: Record<string, unknown> | null,
    notice: { code: string; text: string },
  ): ActionView {
    const now = clock.now()
    const changed = db.prepare(`UPDATE assistant_actions SET status=?, receipt_json=?, error_json=?, updated_at=?
      WHERE id=? AND status='pending'`).run(status, receipt ? stableJson(receipt) : null, error ? stableJson(error) : null, now, row.id).changes
    if (!changed) {
      const current = getRow(row.conversation_id, row.id)
      if (!current) throw new Error('action_not_found')
      return actionViewFromRow(current)
    }
    const current = getRow(row.conversation_id, row.id)!
    const view = actionViewFromRow(current)
    repository.appendEvents(row.turn_id, [
      { type: 'action', actionId: row.id, state: view },
      { type: 'notice', code: notice.code, text: notice.text },
    ])
    repository.finishTurn(row.turn_id, 'completed')
    return view
  }

  function expireIfDue(row: ActionRow): ActionView {
    const now = clock.now()
    if (row.status !== 'pending' || row.expires_at > now) return actionViewFromRow(row)
    return updateFinal(row, 'expired', { decision: 'expired' }, null, {
      code: 'action_expired', text: 'Срок подтверждения истёк. Подготовьте изменение заново.',
    })
  }

  return {
    prepare(conversationId, turnId, toolCallId, unparsedSpec) {
      const spec = actionSpec.parse(unparsedSpec)
      const run = db.transaction(() => {
        const turn = db.prepare('SELECT conversation_id, status FROM assistant_turns WHERE id=?').get(turnId) as { conversation_id: string; status: string } | undefined
        if (!turn || turn.conversation_id !== conversationId) throw new Error('turn_not_found')
        const toolCall = db.prepare("SELECT payload_json FROM assistant_events WHERE turn_id=? AND type='tool_call' AND tool_call_id=?")
          .get(turnId, toolCallId) as { payload_json: string } | undefined
        if (!toolCall) throw new Error('tool_call_not_found')
        const savedCall = assistantEventPart.parse(parseJson<unknown>(toolCall.payload_json))
        if (savedCall.type !== 'tool_call' || savedCall.name !== spec.type) throw new Error('tool_call_mismatch')
        const existing = db.prepare(`SELECT id, conversation_id, turn_id, tool_call_id, spec_json, dependencies_json,
          preview_json, status, expires_at, receipt_json, error_json, created_at FROM assistant_actions WHERE turn_id=? AND tool_call_id=?`)
          .get(turnId, toolCallId) as ActionRow | undefined
        if (existing) {
          if (existing.spec_json !== stableJson(spec)) throw new Error('action_conflict')
          return expireIfDue(existing)
        }
        if (turn.status !== 'running') throw new Error('turn_not_active')
        const pending = db.prepare("SELECT id FROM assistant_actions WHERE conversation_id=? AND status='pending' LIMIT 1").get(conversationId)
        if (pending) throw new Error('pending_confirmation')
        const { preview, dependencies } = makePreview(spec)
        const now = clock.now()
        const expiresAt = new Date(Date.parse(now) + ACTION_TTL_MS).toISOString()
        const id = randomUUID()
        db.prepare(`INSERT INTO assistant_actions (id, conversation_id, turn_id, tool_call_id, spec_json, dependencies_json,
          preview_json, status, expires_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)`)
          .run(id, conversationId, turnId, toolCallId, stableJson(spec), stableJson(dependencies), stableJson(preview), expiresAt, now, now)
        const view = actionViewFromRow(getRow(conversationId, id)!)
        repository.appendEvents(turnId, [
          { type: 'action', actionId: id, state: view },
          { type: 'tool_result', toolCallId, outcome: { status: 'pending_confirmation', action: view } },
        ])
        repository.finishTurn(turnId, 'awaiting_confirmation')
        return view
      }).immediate()
      return run
    },
    decide(conversationId, actionId, decision) {
      const attempt = db.transaction((): ActionView | null => {
        const row = getRow(conversationId, actionId)
        if (!row) return null
        if (row.status !== 'pending') return actionViewFromRow(row)
        if (row.expires_at <= clock.now()) return expireIfDue(row)
        if (decision === 'reject') {
          return updateFinal(row, 'rejected', { decision: 'rejected' }, null, {
            code: 'action_rejected', text: 'Изменение отклонено. Данные не менялись.',
          })
        }
        const spec = actionSpec.parse(parseJson<ActionSpec>(row.spec_json))
        const expected = parseJson<DependencyRevision[]>(row.dependencies_json)
        const actual = inventory.snapshot(spec)
        if (stableJson(actual) !== stableJson(expected)) {
          return updateFinal(row, 'conflict', { decision: 'conflict' }, {
            code: 'action_conflict', message: 'Данные изменились после подготовки. Перечитайте их и подготовьте изменение заново.',
          }, {
            code: 'action_conflict', text: 'Данные изменились после подготовки. Я не применил изменение.',
          })
        }
        const result = inventory.apply(spec)
        const receipt = { operation: spec.type, affectedEntities: result.affectedEntities, after: result.after }
        return updateFinal(row, 'committed', receipt, null, {
          code: 'action_committed', text: 'Изменение выполнено и сохранено.',
        })
      })

      try {
        return attempt.immediate()
      } catch {
        const failSafely = db.transaction((): ActionView | null => {
          const row = getRow(conversationId, actionId)
          if (!row) return null
          if (row.status !== 'pending') return actionViewFromRow(row)
          return updateFinal(row, 'failed', null, {
            code: 'action_failed', message: 'Не удалось сохранить изменение. Данные не были изменены.',
          }, {
            code: 'action_failed', text: 'Не удалось сохранить изменение. Данные не были изменены.',
          })
        }).immediate()
        return failSafely
      }
    },
    get(conversationId, actionId) {
      const run = db.transaction((): ActionView | null => {
        const row = getRow(conversationId, actionId)
        return row ? expireIfDue(row) : null
      }).immediate()
      return run
    },
  }
}
