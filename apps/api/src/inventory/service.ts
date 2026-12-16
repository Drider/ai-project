import type Database from 'better-sqlite3'
import type { ActionSpec } from '@gde/contracts'

export interface DependencyRevision { entity: 'item' | 'place'; id: number; revision: number }
export interface OperationResult {
  affectedEntities: { entity: 'item' | 'place'; id: number }[]
  before: unknown
  after: unknown
}
export interface InventoryService {
  snapshot(spec: ActionSpec): DependencyRevision[]
  apply(spec: ActionSpec): OperationResult
  deletePlace(id: number): string[] | null
  deleteItem(id: number): boolean
  addPhoto(placeId: number, fileName: string): number | null
  deletePhoto(id: number): string | null
}

interface PlaceRow { id: number; name: string; location: string; hint: string | null; revision: number }
interface ItemRow { id: number; place_id: number; name: string; details: string | null; revision: number }

export function createInventoryService(db: Database.Database): InventoryService {
  const place = db.prepare('SELECT id, name, location, hint, revision FROM places WHERE id = ?')
  const item = db.prepare('SELECT id, place_id, name, details, revision FROM items WHERE id = ?')
  const snapshot = (spec: ActionSpec): DependencyRevision[] => {
    switch (spec.type) {
      case 'create_place': return []
      case 'update_place': {
        const row = place.get(spec.input.placeId) as PlaceRow | undefined
        return row ? [{ entity: 'place', id: row.id, revision: row.revision }] : []
      }
      case 'add_items': {
        const row = place.get(spec.input.placeId) as PlaceRow | undefined
        return row ? [{ entity: 'place', id: row.id, revision: row.revision }] : []
      }
      case 'update_item': {
        const row = item.get(spec.input.itemId) as ItemRow | undefined
        if (!row) return []
        const owner = place.get(row.place_id) as PlaceRow | undefined
        return [
          { entity: 'item', id: row.id, revision: row.revision },
          ...(owner ? [{ entity: 'place' as const, id: owner.id, revision: owner.revision }] : []),
        ]
      }
      case 'move_item': {
        const row = item.get(spec.input.itemId) as ItemRow | undefined
        if (!row) return []
        const owner = place.get(row.place_id) as PlaceRow | undefined
        const target = place.get(spec.input.targetPlaceId) as PlaceRow | undefined
        return [
          { entity: 'item', id: row.id, revision: row.revision },
          ...(owner ? [{ entity: 'place' as const, id: owner.id, revision: owner.revision }] : []),
          ...(target && target.id !== owner?.id ? [{ entity: 'place' as const, id: target.id, revision: target.revision }] : []),
        ]
      }
    }
  }

  return {
    snapshot,
    deletePlace(id) {
      if (!place.get(id)) return null
      const files = (db.prepare('SELECT file_name FROM photos WHERE place_id = ? ORDER BY id').all(id) as { file_name: string }[]).map((row) => row.file_name)
      db.prepare('DELETE FROM places WHERE id = ?').run(id)
      return files
    },
    deleteItem(id) {
      const row = item.get(id) as ItemRow | undefined
      if (!row) return false
      db.prepare('DELETE FROM items WHERE id = ?').run(id)
      db.prepare("UPDATE places SET revision = revision + 1, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?").run(row.place_id)
      return true
    },
    addPhoto(placeId, fileName) {
      if (!place.get(placeId)) return null
      const result = db.prepare('INSERT INTO photos (place_id, file_name) VALUES (?, ?)').run(placeId, fileName)
      db.prepare("UPDATE places SET revision = revision + 1, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?").run(placeId)
      return Number(result.lastInsertRowid)
    },
    deletePhoto(id) {
      const row = db.prepare('SELECT id, place_id, file_name FROM photos WHERE id = ?').get(id) as { id: number; place_id: number; file_name: string } | undefined
      if (!row) return null
      db.prepare('DELETE FROM photos WHERE id = ?').run(id)
      db.prepare("UPDATE places SET revision = revision + 1, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?").run(row.place_id)
      return row.file_name
    },
    apply(spec) {
      switch (spec.type) {
        case 'create_place': {
          const result = db.prepare('INSERT INTO places (name, location, hint) VALUES (?, ?, ?)').run(spec.input.name, spec.input.location, spec.input.hint)
          const id = Number(result.lastInsertRowid)
          return { affectedEntities: [{ entity: 'place', id }], before: null, after: place.get(id) }
        }
        case 'update_place': {
          const before = place.get(spec.input.placeId)
          if (!before) throw new Error('not_found')
          const patch = spec.input.patch
          db.prepare("UPDATE places SET name = COALESCE(?, name), location = COALESCE(?, location), hint = CASE WHEN ? THEN ? ELSE hint END, revision = revision + 1, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?")
            .run(patch.name ?? null, patch.location ?? null, Number(patch.hint !== undefined), patch.hint ?? null, spec.input.placeId)
          return { affectedEntities: [{ entity: 'place', id: spec.input.placeId }], before, after: place.get(spec.input.placeId) }
        }
        case 'add_items': {
          const owner = place.get(spec.input.placeId)
          if (!owner) throw new Error('not_found')
          const insert = db.prepare('INSERT INTO items (place_id, name, details) VALUES (?, ?, ?)')
          const inserted = spec.input.items.map((entry) => Number(insert.run(spec.input.placeId, entry.name, entry.details).lastInsertRowid))
          db.prepare("UPDATE places SET revision = revision + 1, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?").run(spec.input.placeId)
          const after = inserted.map((id) => item.get(id))
          return { affectedEntities: [{ entity: 'place', id: spec.input.placeId }, ...inserted.map((id) => ({ entity: 'item' as const, id }))], before: [], after }
        }
        case 'update_item': {
          const before = item.get(spec.input.itemId) as ItemRow | undefined
          if (!before) throw new Error('not_found')
          const patch = spec.input.patch
          db.prepare("UPDATE items SET name = COALESCE(?, name), details = CASE WHEN ? THEN ? ELSE details END, revision = revision + 1 WHERE id = ?")
            .run(patch.name ?? null, Number(patch.details !== undefined), patch.details ?? null, spec.input.itemId)
          db.prepare("UPDATE places SET revision = revision + 1, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?").run(before.place_id)
          return { affectedEntities: [{ entity: 'item', id: before.id }, { entity: 'place', id: before.place_id }], before, after: item.get(before.id) }
        }
        case 'move_item': {
          const before = item.get(spec.input.itemId) as ItemRow | undefined
          if (!before || !place.get(spec.input.targetPlaceId)) throw new Error('not_found')
          db.prepare('UPDATE items SET place_id = ?, revision = revision + 1 WHERE id = ?').run(spec.input.targetPlaceId, spec.input.itemId)
          db.prepare("UPDATE places SET revision = revision + 1, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id IN (?, ?)").run(before.place_id, spec.input.targetPlaceId)
          return { affectedEntities: [{ entity: 'item', id: before.id }, { entity: 'place', id: before.place_id }, { entity: 'place', id: spec.input.targetPlaceId }], before, after: item.get(before.id) }
        }
      }
    },
  }
}
