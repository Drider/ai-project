import { createHash, randomUUID } from 'node:crypto'
import type Database from 'better-sqlite3'
import { photoItemActionInput, photoItemActionView, type PhotoItemActionInput, type PhotoItemActionView } from '@gde/contracts'
import type { AssistantRepository } from '../assistant/repository.ts'
import type { InventoryService } from '../inventory/service.ts'
import type { PhotoStorage } from '../photos.ts'
import type { PhotoSearchRepository } from './repository.ts'

const ACTION_TTL_MS = 30 * 60_000

type ActionStatus = PhotoItemActionView['status']
interface ActionRow {
  id: string
  client_request_id: string
  request_digest: string
  search_id: string
  conversation_id: string | null
  candidate_id: string
  place_id: number
  place_revision: number
  name: string
  details: string | null
  photo_ids_json: string
  preview_json: string
  status: ActionStatus
  expires_at: string
  receipt_json: string | null
  error_json: string | null
  created_at: string
}

export class PhotoActionError extends Error {
  readonly code: 'not_found' | 'photo_search_expired' | 'invalid_request' | 'idempotency_conflict' | 'pending_confirmation' | 'conversation_busy'
  constructor(code: 'not_found' | 'photo_search_expired' | 'invalid_request' | 'idempotency_conflict' | 'pending_confirmation' | 'conversation_busy', message: string) {
    super(message)
    this.code = code
  }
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

function json<T>(value: string | null): T | undefined { return value === null ? undefined : JSON.parse(value) as T }

export interface PhotoActionClock { now(): string }

export function createPhotoActionService(options: {
  db: Database.Database
  inventory: InventoryService
  searches: PhotoSearchRepository
  sourcePhotos: PhotoStorage
  itemPhotos: PhotoStorage
  assistantRepository?: AssistantRepository
  clock?: PhotoActionClock
}) {
  const { db, inventory, searches, sourcePhotos, itemPhotos, assistantRepository } = options
  const clock = options.clock ?? { now: () => new Date().toISOString() }
  const selectById = db.prepare('SELECT * FROM photo_item_actions WHERE id=?')
  const selectByRequest = db.prepare('SELECT * FROM photo_item_actions WHERE client_request_id=?')

  function row(id: string): ActionRow | undefined { return selectById.get(id) as ActionRow | undefined }

  function view(value: ActionRow): PhotoItemActionView {
    return photoItemActionView.parse({
      id: value.id,
      ...(value.conversation_id ? { conversationId: value.conversation_id } : {}),
      type: 'create_photo_item',
      status: value.status,
      createdAt: value.created_at,
      expiresAt: value.expires_at,
      preview: JSON.parse(value.preview_json) as Record<string, unknown>,
      ...(value.receipt_json ? { receipt: JSON.parse(value.receipt_json) as Record<string, unknown> } : {}),
      ...(value.error_json ? { error: JSON.parse(value.error_json) as Record<string, unknown> } : {}),
    })
  }

  function requireSource(searchId: string, conversationId?: string) {
    const search = searches.findById(searchId)
    if (!search) throw new PhotoActionError('not_found', 'Поиск по фото не найден.')
    if (conversationId) {
      if (!assistantRepository?.conversationExists(conversationId) || search.continuedConversationId !== conversationId) {
        throw new PhotoActionError('not_found', 'Снимки недоступны в этом диалоге.')
      }
    } else {
      if (search.continuedConversationId) throw new PhotoActionError('not_found', 'Поиск уже продолжен в диалоге.')
      if (search.expiresAt <= Date.parse(clock.now())) throw new PhotoActionError('photo_search_expired', 'Срок поиска истёк. Загрузите снимок ещё раз.')
    }
    const availablePhotos = searches.photos(searchId)
    if (!availablePhotos.length) throw new PhotoActionError('photo_search_expired', 'Исходные снимки больше недоступны.')
    return { search, availablePhotos }
  }

  function sourceAllows(rowValue: ActionRow, currentPhotos = searches.photos(rowValue.search_id)): boolean {
    const selectedIds = JSON.parse(rowValue.photo_ids_json) as string[]
    const photosAvailable = selectedIds.every((id) => currentPhotos.some((photo) => photo.id === id))
    if (rowValue.conversation_id) {
      return !!assistantRepository?.conversationExists(rowValue.conversation_id)
        && searches.findById(rowValue.search_id)?.continuedConversationId === rowValue.conversation_id
        && photosAvailable
    }
    const source = searches.findById(rowValue.search_id)
    return !!source && !source.continuedConversationId && source.expiresAt > Date.parse(clock.now())
      && photosAvailable
  }

  function finalize(rowValue: ActionRow, status: ActionStatus, receipt: Record<string, unknown> | null, error: Record<string, unknown> | null): PhotoItemActionView {
    db.prepare(`UPDATE photo_item_actions SET status=?, receipt_json=?, error_json=?, updated_at=? WHERE id=? AND status='pending'`)
      .run(status, receipt ? stableJson(receipt) : null, error ? stableJson(error) : null, clock.now(), rowValue.id)
    const current = row(rowValue.id)
    if (!current) throw new PhotoActionError('not_found', 'Предпросмотр изменения не найден.')
    const result = view(current)
    if (current.conversation_id && assistantRepository?.conversationExists(current.conversation_id)) {
      assistantRepository.appendConversationEvent(current.conversation_id, { type: 'action', actionId: current.id, state: result })
    }
    return result
  }

  function terminalForExpiry(rowValue: ActionRow): PhotoItemActionView {
    return finalize(rowValue, 'expired', { decision: 'expired' }, {
      code: 'action_expired', message: 'Срок подтверждения истёк. Подготовьте изменение заново.',
    })
  }

  function find(actionId: string, conversationId?: string, searchId?: string): ActionRow | undefined {
    const value = row(actionId)
    if (!value || (conversationId ? value.conversation_id !== conversationId : value.conversation_id !== null) || (searchId && value.search_id !== searchId)) return undefined
    return value
  }

  return {
    preparePhotoAction(searchId: string, unparsed: PhotoItemActionInput, conversationId?: string): PhotoItemActionView {
      const input = photoItemActionInput.parse(unparsed)
      const requestDigest = createHash('sha256').update(stableJson({ searchId, conversationId: conversationId ?? null, input })).digest('hex')
      const replay = selectByRequest.get(input.clientRequestId) as ActionRow | undefined
      if (replay) {
        if (replay.request_digest !== requestDigest) throw new PhotoActionError('idempotency_conflict', 'Идентификатор запроса уже использован для другого изменения.')
        if (replay.status === 'pending' && replay.expires_at <= clock.now()) return terminalForExpiry(replay)
        return view(replay)
      }
      const { search, availablePhotos } = requireSource(searchId, conversationId)
      const candidate = search.description?.candidates.find(({ id }) => id === input.candidateId)
      if (!candidate || new Set(input.photoIds).size !== input.photoIds.length) throw new PhotoActionError('invalid_request', 'Проверьте выбранный предмет и снимки.')
      const allowedPhotoIds = new Set(candidate.photoIndexes.map((index) => availablePhotos[index]?.id).filter((id): id is string => !!id))
      if (input.photoIds.some((id) => !allowedPhotoIds.has(id))) throw new PhotoActionError('invalid_request', 'Выберите только снимки, на которых распознан этот предмет.')
      const place = inventory.getPlaceVersioned(input.placeId)
      if (!place) throw new PhotoActionError('not_found', 'Коробка не найдена.')
      const now = clock.now()
      const expiresAt = Math.min(Date.parse(now) + ACTION_TTL_MS, conversationId ? Number.POSITIVE_INFINITY : search.expiresAt)
      if (expiresAt <= Date.parse(now)) throw new PhotoActionError('photo_search_expired', 'Срок поиска истёк. Загрузите снимок ещё раз.')
      const preview = {
        operation: 'create_photo_item',
        searchId,
        candidate: { id: candidate.id, name: candidate.name, details: candidate.details, photoIndexes: candidate.photoIndexes },
        place: { id: place.id, name: place.name, location: place.location },
        name: input.name,
        details: input.details,
        photoIds: input.photoIds,
      }
      const id = randomUUID()
      const createdAt = now
      return db.transaction(() => {
        const raced = selectByRequest.get(input.clientRequestId) as ActionRow | undefined
        if (raced) {
          if (raced.request_digest !== requestDigest) throw new PhotoActionError('idempotency_conflict', 'Идентификатор запроса уже использован для другого изменения.')
          return view(raced)
        }
        if (conversationId) {
          if (db.prepare("SELECT 1 FROM assistant_turns WHERE conversation_id=? AND status IN ('queued','running') LIMIT 1").get(conversationId)) {
            throw new PhotoActionError('conversation_busy', 'Дождитесь завершения текущего запроса в диалоге.')
          }
          const existingAction = db.prepare("SELECT 1 FROM assistant_actions WHERE conversation_id=? AND status='pending' AND expires_at>? UNION ALL SELECT 1 FROM photo_item_actions WHERE conversation_id=? AND status='pending' AND expires_at>? LIMIT 1")
            .get(conversationId, now, conversationId, now)
          if (existingAction) throw new PhotoActionError('pending_confirmation', 'Сначала подтвердите или отклоните подготовленное изменение.')
        }
        db.prepare(`INSERT INTO photo_item_actions (id, client_request_id, request_digest, search_id, conversation_id,
          candidate_id, place_id, place_revision, name, details, photo_ids_json, preview_json, status, expires_at, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)`)
          .run(id, input.clientRequestId, requestDigest, searchId, conversationId ?? null, candidate.id, place.id, place.revision,
            input.name, input.details, stableJson(input.photoIds), stableJson(preview), new Date(expiresAt).toISOString(), createdAt, createdAt)
        const prepared = view(row(id)!)
        if (conversationId && assistantRepository?.conversationExists(conversationId)) {
          assistantRepository.appendConversationEvent(conversationId, { type: 'action', actionId: prepared.id, state: prepared })
        }
        return prepared
      }).immediate()
    },

    getPhotoAction(actionId: string, conversationId?: string, searchId?: string): PhotoItemActionView | null {
      const current = find(actionId, conversationId, searchId)
      if (!current) return null
      if (current.status === 'pending' && current.expires_at <= clock.now()) return terminalForExpiry(current)
      return view(current)
    },

    async decidePhotoAction(actionId: string, decision: 'confirm' | 'reject', conversationId?: string, searchId?: string): Promise<PhotoItemActionView | null> {
      const initial = find(actionId, conversationId, searchId)
      if (!initial) return null
      if (initial.status !== 'pending') return view(initial)
      if (initial.expires_at <= clock.now()) return terminalForExpiry(initial)
      if (decision === 'reject') {
        return db.transaction(() => {
          const current = row(actionId)
          if (!current) return null
          if (current.status !== 'pending') return view(current)
          if (current.expires_at <= clock.now()) return terminalForExpiry(current)
          return finalize(current, 'rejected', { decision: 'rejected' }, null)
        }).immediate()
      }

      const source = searches.findById(initial.search_id)
      const availablePhotos = searches.photos(initial.search_id)
      if (!sourceAllows(initial, availablePhotos)) return terminalForExpiry(initial)
      const selectedIds = JSON.parse(initial.photo_ids_json) as string[]
      const files = new Map(availablePhotos.map(({ id, fileName }) => [id, fileName]))
      if (selectedIds.some((id) => !files.has(id))) return terminalForExpiry(initial)
      const loaded = await Promise.all(selectedIds.map(async (id) => sourcePhotos.read(files.get(id)!)))
      const savedNames: string[] = []
      async function discardUnownedFiles(fileNames: string[]) {
        for (const fileName of fileNames) {
          const owned = db.prepare('SELECT 1 FROM photos WHERE file_name=? UNION ALL SELECT 1 FROM item_photos WHERE file_name=? LIMIT 1').get(fileName, fileName)
          if (!owned) db.prepare('INSERT OR IGNORE INTO photo_file_deletions (file_name) VALUES (?)').run(fileName)
        }
        await Promise.all(fileNames.map(async (fileName) => {
          const owned = db.prepare('SELECT 1 FROM photos WHERE file_name=? UNION ALL SELECT 1 FROM item_photos WHERE file_name=? LIMIT 1').get(fileName, fileName)
          if (owned) return
          try {
            await itemPhotos.remove(fileName)
            db.prepare('DELETE FROM photo_file_deletions WHERE file_name=? AND NOT EXISTS (SELECT 1 FROM photos WHERE file_name=?) AND NOT EXISTS (SELECT 1 FROM item_photos WHERE file_name=?)').run(fileName, fileName, fileName)
          } catch { /* queued for the permanent photo cleanup worker */ }
        }))
      }
      try {
        for (const photo of loaded) savedNames.push(await itemPhotos.save(photo.data, photo.mediaType))
        let committedHere = false
        const result = db.transaction((): PhotoItemActionView | null => {
          const current = row(actionId)
          if (!current) return null
          if (current.status !== 'pending') return view(current)
          if (current.expires_at <= clock.now() || !sourceAllows(current)) return terminalForExpiry(current)
          const currentPlace = inventory.getPlaceVersioned(current.place_id)
          if (!currentPlace || currentPlace.revision !== current.place_revision) {
            return finalize(current, 'conflict', { decision: 'conflict' }, {
              code: 'action_conflict', message: 'Коробка изменилась после подготовки. Перечитайте её и подготовьте изменение заново.',
            })
          }
          const itemId = inventory.createItemWithPhotos(current.place_id, current.name, current.details, savedNames)
          if (!itemId) {
            return finalize(current, 'conflict', { decision: 'conflict' }, {
              code: 'action_conflict', message: 'Коробка больше недоступна. Выберите другую и подготовьте изменение заново.',
            })
          }
          const photoIds = db.prepare('SELECT id FROM item_photos WHERE item_id=? ORDER BY id').all(itemId).map((photo) => Number((photo as { id: number }).id))
          committedHere = true
          return finalize(current, 'committed', { itemId, photoIds }, null)
        }).immediate()
        if (!committedHere) await discardUnownedFiles(savedNames)
        return result
      } catch (error) {
        await discardUnownedFiles(savedNames)
        throw error
      }
    },
  }
}

export type PhotoActionService = ReturnType<typeof createPhotoActionService>
