import type Database from 'better-sqlite3'
import type { ActionSpec, Item, ItemPatch } from '@gde/contracts'

export interface DependencyRevision { entity: 'item' | 'place'; id: number; revision: number }
export interface InventoryChange { entity: 'item' | 'place'; id: number; deleted: boolean; affectedPlaceIds: number[] }
export interface OperationResult {
  affectedEntities: { entity: 'item' | 'place'; id: number }[]
  before: unknown
  after: unknown
}
export interface InventoryService {
  snapshot(spec: ActionSpec): DependencyRevision[]
  getItemVersioned(id: number): (ItemRow & { placeId: number }) | null
  getPlaceVersioned(id: number): PlaceRow | null
  updateItem(id: number, patch: ItemPatch): Item | null
  apply(spec: ActionSpec): OperationResult
  deletePlace(id: number): string[] | null
  deleteItem(id: number): boolean
  createItemWithPhotos(placeId: number, name: string, details: string | null, photos: ItemPhotoInput[]): number | null
  updateItemWithPhotos(itemId: number, patch: { name?: string; details?: string | null }, photos: ItemPhotoInput[]): { item: Item; addedPhotoIds: number[] } | null
  deleteItemPhoto(itemId: number, photoId: number): string | null
  addPhoto(placeId: number, fileName: string): number | null
  deletePhoto(id: number): string | null
}

export interface ItemPhotoInput { fileName: string; sourceSearchId: string; sourcePhotoId: string; contentHash: string }

interface PlaceRow { id: number; name: string; location: string; hint: string | null; revision: number }
interface ItemRow { id: number; place_id: number; name: string; details: string | null; revision: number }

export function createInventoryService(db: Database.Database, options: { onChanged?: (changes: InventoryChange[]) => void } = {}): InventoryService {
  const place = db.prepare('SELECT id, name, location, hint, revision FROM places WHERE id = ?')
  const item = db.prepare('SELECT id, place_id, name, details, revision FROM items WHERE id = ?')
  const notify = (changes: InventoryChange[]) => options.onChanged?.(changes)
  const queuePhotoDeletionIfUnowned = (fileNames: string[]) => {
    for (const fileName of fileNames) {
      const owner = db.prepare('SELECT 1 FROM photos WHERE file_name=? UNION ALL SELECT 1 FROM item_photos WHERE file_name=? LIMIT 1').get(fileName, fileName)
      if (!owner) db.prepare('INSERT OR IGNORE INTO photo_file_deletions (file_name) VALUES (?)').run(fileName)
    }
  }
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
    getItemVersioned(id) {
      const row = item.get(id) as ItemRow | undefined
      return row ? { ...row, placeId: row.place_id } : null
    },
    getPlaceVersioned(id) { return place.get(id) as PlaceRow | undefined ?? null },
    updateItem(id, patch) {
      const before = item.get(id) as ItemRow | undefined
      if (!before || (patch.placeId !== undefined && !place.get(patch.placeId))) return null
      const nextPlaceId = patch.placeId ?? before.place_id
      db.prepare("UPDATE items SET place_id = ?, name = COALESCE(?, name), details = CASE WHEN ? THEN ? ELSE details END, revision = revision + 1 WHERE id = ?")
        .run(nextPlaceId, patch.name ?? null, Number(patch.details !== undefined), patch.details ?? null, id)
      const affectedPlaceIds = [...new Set([before.place_id, nextPlaceId])]
      for (const placeId of affectedPlaceIds) {
        db.prepare("UPDATE places SET revision = revision + 1, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?").run(placeId)
      }
      notify([
        { entity: 'item', id, deleted: false, affectedPlaceIds },
        ...affectedPlaceIds.map((placeId) => ({ entity: 'place' as const, id: placeId, deleted: false, affectedPlaceIds })),
      ])
      const after = item.get(id) as ItemRow
      return { id: after.id, placeId: after.place_id, name: after.name, details: after.details }
    },
    deletePlace(id) {
      if (!place.get(id)) return null
      const files = [
        ...(db.prepare('SELECT file_name FROM photos WHERE place_id = ? ORDER BY id').all(id) as { file_name: string }[]),
        ...(db.prepare('SELECT item_photos.file_name FROM item_photos JOIN items ON items.id=item_photos.item_id WHERE items.place_id=? ORDER BY item_photos.id').all(id) as { file_name: string }[]),
      ].map((row) => row.file_name)
      db.prepare('DELETE FROM places WHERE id = ?').run(id)
      queuePhotoDeletionIfUnowned(files)
      notify([{ entity: 'place', id, deleted: true, affectedPlaceIds: [id] }])
      return files
    },
    deleteItem(id) {
      const row = item.get(id) as ItemRow | undefined
      if (!row) return false
      const files = (db.prepare('SELECT file_name FROM item_photos WHERE item_id=?').all(id) as { file_name: string }[]).map(({ file_name }) => file_name)
      db.prepare('DELETE FROM items WHERE id = ?').run(id)
      queuePhotoDeletionIfUnowned(files)
      db.prepare("UPDATE places SET revision = revision + 1, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?").run(row.place_id)
      notify([{ entity: 'item', id, deleted: true, affectedPlaceIds: [row.place_id] }, { entity: 'place', id: row.place_id, deleted: false, affectedPlaceIds: [row.place_id] }])
      return true
    },
    createItemWithPhotos(placeId, name, details, photos) {
      if (!place.get(placeId)) return null
      const result = db.prepare('INSERT INTO items (place_id, name, details) VALUES (?, ?, ?)').run(placeId, name, details)
      const itemId = Number(result.lastInsertRowid)
      const attach = db.prepare('INSERT INTO item_photos (item_id, file_name, source_search_id, source_photo_id, content_sha256) VALUES (?, ?, ?, ?, ?)')
      const seenHashes = new Set<string>()
      for (const photo of photos) {
        if (seenHashes.has(photo.contentHash)) continue
        seenHashes.add(photo.contentHash)
        attach.run(itemId, photo.fileName, photo.sourceSearchId, photo.sourcePhotoId, photo.contentHash)
      }
      db.prepare("UPDATE places SET revision = revision + 1, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?").run(placeId)
      notify([
        { entity: 'item', id: itemId, deleted: false, affectedPlaceIds: [placeId] },
        { entity: 'place', id: placeId, deleted: false, affectedPlaceIds: [placeId] },
      ])
      return itemId
    },
    updateItemWithPhotos(itemId, patch, photos) {
      const before = item.get(itemId) as ItemRow | undefined
      if (!before) return null
      const addedPhotoIds: number[] = []
      const attach = db.prepare('INSERT INTO item_photos (item_id, file_name, source_search_id, source_photo_id, content_sha256) VALUES (?, ?, ?, ?, ?)')
      const existingSource = db.prepare('SELECT id FROM item_photos WHERE item_id=? AND source_search_id=? AND source_photo_id=?')
      const existingContent = db.prepare('SELECT id FROM item_photos WHERE item_id=? AND content_sha256=?')
      for (const photo of photos) {
        if (existingSource.get(itemId, photo.sourceSearchId, photo.sourcePhotoId) || existingContent.get(itemId, photo.contentHash)) continue
        const inserted = attach.run(itemId, photo.fileName, photo.sourceSearchId, photo.sourcePhotoId, photo.contentHash)
        addedPhotoIds.push(Number(inserted.lastInsertRowid))
      }
      const hasFieldChanges = patch.name !== undefined || patch.details !== undefined
      const changed = hasFieldChanges || addedPhotoIds.length > 0
      if (hasFieldChanges) {
        db.prepare('UPDATE items SET name=CASE WHEN ? THEN ? ELSE name END, details=CASE WHEN ? THEN ? ELSE details END, revision=revision+1 WHERE id=?')
          .run(Number(patch.name !== undefined), patch.name ?? null, Number(patch.details !== undefined), patch.details ?? null, itemId)
      } else if (addedPhotoIds.length > 0) {
        db.prepare('UPDATE items SET revision=revision+1 WHERE id=?').run(itemId)
      }
      if (!changed) {
        const photoIds = (db.prepare('SELECT id FROM item_photos WHERE item_id=? ORDER BY id').all(itemId) as { id: number }[]).map(({ id }) => id)
        return { item: { id: before.id, placeId: before.place_id, name: before.name, details: before.details, photoIds }, addedPhotoIds }
      }
      db.prepare("UPDATE places SET revision=revision+1, updated_at=strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id=?").run(before.place_id)
      notify([
        { entity: 'item', id: itemId, deleted: false, affectedPlaceIds: [before.place_id] },
        { entity: 'place', id: before.place_id, deleted: false, affectedPlaceIds: [before.place_id] },
      ])
      const after = item.get(itemId) as ItemRow
      const photoIds = (db.prepare('SELECT id FROM item_photos WHERE item_id=? ORDER BY id').all(itemId) as { id: number }[]).map(({ id }) => id)
      return { item: { id: after.id, placeId: after.place_id, name: after.name, details: after.details, photoIds }, addedPhotoIds }
    },
    deleteItemPhoto(itemId, photoId) {
      const row = db.prepare('SELECT item_photos.file_name, items.place_id FROM item_photos JOIN items ON items.id=item_photos.item_id WHERE item_photos.id=? AND item_photos.item_id=?')
        .get(photoId, itemId) as { file_name: string; place_id: number } | undefined
      if (!row) return null
      db.prepare('DELETE FROM item_photos WHERE id=?').run(photoId)
      queuePhotoDeletionIfUnowned([row.file_name])
      db.prepare('UPDATE items SET revision=revision+1 WHERE id=?').run(itemId)
      db.prepare("UPDATE places SET revision=revision+1, updated_at=strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id=?").run(row.place_id)
      notify([
        { entity: 'item', id: itemId, deleted: false, affectedPlaceIds: [row.place_id] },
        { entity: 'place', id: row.place_id, deleted: false, affectedPlaceIds: [row.place_id] },
      ])
      return row.file_name
    },
    addPhoto(placeId, fileName) {
      if (!place.get(placeId)) return null
      const result = db.prepare('INSERT INTO photos (place_id, file_name) VALUES (?, ?)').run(placeId, fileName)
      db.prepare("UPDATE places SET revision = revision + 1, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?").run(placeId)
      notify([{ entity: 'place', id: placeId, deleted: false, affectedPlaceIds: [placeId] }])
      return Number(result.lastInsertRowid)
    },
    deletePhoto(id) {
      const row = db.prepare('SELECT id, place_id, file_name FROM photos WHERE id = ?').get(id) as { id: number; place_id: number; file_name: string } | undefined
      if (!row) return null
      db.prepare('DELETE FROM photos WHERE id = ?').run(id)
      queuePhotoDeletionIfUnowned([row.file_name])
      db.prepare("UPDATE places SET revision = revision + 1, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?").run(row.place_id)
      notify([{ entity: 'place', id: row.place_id, deleted: false, affectedPlaceIds: [row.place_id] }])
      return row.file_name
    },
    apply(spec) {
      switch (spec.type) {
        case 'create_place': {
          const result = db.prepare('INSERT INTO places (name, location, hint) VALUES (?, ?, ?)').run(spec.input.name, spec.input.location, spec.input.hint)
          const id = Number(result.lastInsertRowid)
          notify([{ entity: 'place', id, deleted: false, affectedPlaceIds: [id] }])
          return { affectedEntities: [{ entity: 'place', id }], before: null, after: place.get(id) }
        }
        case 'update_place': {
          const before = place.get(spec.input.placeId)
          if (!before) throw new Error('not_found')
          const patch = spec.input.patch
          db.prepare("UPDATE places SET name = COALESCE(?, name), location = COALESCE(?, location), hint = CASE WHEN ? THEN ? ELSE hint END, revision = revision + 1, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?")
            .run(patch.name ?? null, patch.location ?? null, Number(patch.hint !== undefined), patch.hint ?? null, spec.input.placeId)
          notify([{ entity: 'place', id: spec.input.placeId, deleted: false, affectedPlaceIds: [spec.input.placeId] }])
          return { affectedEntities: [{ entity: 'place', id: spec.input.placeId }], before, after: place.get(spec.input.placeId) }
        }
        case 'add_items': {
          const owner = place.get(spec.input.placeId)
          if (!owner) throw new Error('not_found')
          const insert = db.prepare('INSERT INTO items (place_id, name, details) VALUES (?, ?, ?)')
          const inserted = spec.input.items.map((entry) => Number(insert.run(spec.input.placeId, entry.name, entry.details).lastInsertRowid))
          db.prepare("UPDATE places SET revision = revision + 1, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?").run(spec.input.placeId)
          notify([{ entity: 'place', id: spec.input.placeId, deleted: false, affectedPlaceIds: [spec.input.placeId] }, ...inserted.map((id) => ({ entity: 'item' as const, id, deleted: false, affectedPlaceIds: [spec.input.placeId] }))])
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
          notify([{ entity: 'item', id: before.id, deleted: false, affectedPlaceIds: [before.place_id] }, { entity: 'place', id: before.place_id, deleted: false, affectedPlaceIds: [before.place_id] }])
          return { affectedEntities: [{ entity: 'item', id: before.id }, { entity: 'place', id: before.place_id }], before, after: item.get(before.id) }
        }
        case 'move_item': {
          const before = item.get(spec.input.itemId) as ItemRow | undefined
          if (!before || !place.get(spec.input.targetPlaceId)) throw new Error('not_found')
          db.prepare('UPDATE items SET place_id = ?, revision = revision + 1 WHERE id = ?').run(spec.input.targetPlaceId, spec.input.itemId)
          db.prepare("UPDATE places SET revision = revision + 1, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id IN (?, ?)").run(before.place_id, spec.input.targetPlaceId)
          notify([{ entity: 'item', id: before.id, deleted: false, affectedPlaceIds: [before.place_id, spec.input.targetPlaceId] }, { entity: 'place', id: before.place_id, deleted: false, affectedPlaceIds: [before.place_id, spec.input.targetPlaceId] }, { entity: 'place', id: spec.input.targetPlaceId, deleted: false, affectedPlaceIds: [before.place_id, spec.input.targetPlaceId] }])
          return { affectedEntities: [{ entity: 'item', id: before.id }, { entity: 'place', id: before.place_id }, { entity: 'place', id: spec.input.targetPlaceId }], before, after: item.get(before.id) }
        }
      }
    },
  }
}
