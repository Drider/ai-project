import type Database from 'better-sqlite3'
import type {
  Item,
  ItemInput,
  ItemPatch,
  PlaceDetails,
  PlaceInput,
  PlacePatch,
  PlaceSummary,
  AppearanceSettings,
  Theme,
} from '@gde/contracts'
import { createInventoryService, type InventoryChange } from './inventory/service.ts'
import { createRagIndexStore } from './rag/index-store.ts'

export interface InventoryPlace {
  id: number
  name: string
  location: string
  hint: string | null
  items: Item[]
}

export interface Store {
  getAppearance(): AppearanceSettings
  setAppearance(theme: Theme): AppearanceSettings
  listPlaces(): PlaceSummary[]
  getPlace(id: number): PlaceDetails | null
  createPlace(input: PlaceInput): PlaceDetails
  updatePlace(id: number, patch: PlacePatch): PlaceDetails | null
  deletePlace(id: number): string[] | null
  addPhoto(placeId: number, fileName: string): number | null
  getPhotoFile(id: number): string | null
  getPlacePhotoFiles(placeId: number, photoIds: number[]): string[] | null
  getItemPhotoFiles(itemId: number, photoIds?: number[]): string[] | null
  getItemPhotoFile(itemId: number, photoId: number): string | null
  addItemPhoto(itemId: number, fileName: string): Item | null
  deleteItemPhoto(itemId: number, photoId: number): string | null
  deletePhoto(id: number): string | null
  addItems(placeId: number, items: ItemInput[]): Item[] | null
  updateItem(id: number, patch: ItemPatch): Item | null
  deleteItem(id: number): boolean
  isPhotoFileOwned(fileName: string): boolean
  finishPhotoDeletion(fileName: string): void
  inventory(): InventoryPlace[]
}

interface PlaceRow {
  id: number
  name: string
  location: string
  hint: string | null
  itemCount?: number
}

interface ItemRow {
  id: number
  place_id: number
  name: string
  details: string | null
}

interface PhotoRow {
  id: number
  file_name: string
}

export function createStore(db: Database.Database, onChanged?: (changes: InventoryChange[]) => void): Store {
  const defaultIndex = onChanged ? null : createRagIndexStore(db)
  const inventoryService = createInventoryService(db, { onChanged: onChanged ?? defaultIndex!.syncChanges })
  defaultIndex?.syncAll()
  const getPlaceRow = db.prepare('SELECT id, name, location, hint FROM places WHERE id = ?')
  const getItems = db.prepare('SELECT id, place_id, name, details FROM items WHERE place_id = ? ORDER BY id')
  const getPhotoIds = db.prepare('SELECT id FROM photos WHERE place_id = ? ORDER BY id')
  const getItemPhotoIds = db.prepare('SELECT id FROM item_photos WHERE item_id = ? ORDER BY id')
  const getAppearanceRow = db.prepare('SELECT theme FROM appearance_settings WHERE id = 1')
  const updateAppearance = db.prepare('UPDATE appearance_settings SET theme = ? WHERE id = 1')

  function toItem(row: ItemRow): Item {
    return { id: row.id, placeId: row.place_id, name: row.name, details: row.details, photoIds: (getItemPhotoIds.all(row.id) as { id: number }[]).map(({ id }) => id) }
  }

  function getPlace(id: number): PlaceDetails | null {
    const row = getPlaceRow.get(id) as PlaceRow | undefined
    if (!row) return null
    const photoIds = (getPhotoIds.all(id) as { id: number }[]).map((photo) => photo.id)
    const items = (getItems.all(id) as ItemRow[]).map(toItem)
    return { id: row.id, name: row.name, location: row.location, hint: row.hint, photoIds, items }
  }

  function getItem(id: number): Item | null {
    const row = db.prepare('SELECT id, place_id, name, details FROM items WHERE id = ?').get(id) as ItemRow | undefined
    return row ? toItem(row) : null
  }

  return {
    getAppearance() {
      const row = getAppearanceRow.get() as { theme: Theme }
      return { theme: row.theme }
    },

    setAppearance(theme) {
      return db.transaction(() => {
        updateAppearance.run(theme)
        return { theme: (getAppearanceRow.get() as { theme: Theme }).theme }
      })()
    },

    listPlaces() {
      const rows = db.prepare(`
        SELECT places.id, places.name, places.location, places.hint,
          (SELECT COUNT(*) FROM items WHERE items.place_id = places.id) AS itemCount
        FROM places ORDER BY places.id
      `).all() as PlaceRow[]

      return rows.map((row) => ({
        id: row.id,
        name: row.name,
        location: row.location,
        hint: row.hint,
        itemCount: row.itemCount ?? 0,
        photoIds: (getPhotoIds.all(row.id) as { id: number }[]).map((photo) => photo.id),
      }))
    },

    getPlace,

    createPlace(input) {
      return db.transaction(() => {
        const result = inventoryService.apply({ type: 'create_place', input })
        return getPlace(result.affectedEntities[0]!.id)!
      })()
    },

    updatePlace(id, patch) {
      if (!getPlaceRow.get(id)) return null
      return db.transaction(() => {
        inventoryService.apply({ type: 'update_place', input: { placeId: id, patch } })
        return getPlace(id)
      })()
    },

    deletePlace(id) {
      return db.transaction(() => inventoryService.deletePlace(id))()
    },

    addPhoto(placeId, fileName) {
      return db.transaction(() => inventoryService.addPhoto(placeId, fileName))()
    },

    getPhotoFile(id) {
      const row = db.prepare('SELECT file_name FROM photos WHERE id = ?').get(id) as { file_name: string } | undefined
      return row?.file_name ?? null
    },

    getPlacePhotoFiles(placeId, photoIds) {
      if (!getPlaceRow.get(placeId)) return null
      if (photoIds.length === 0) return []
      const placeholders = photoIds.map(() => '?').join(', ')
      const rows = db.prepare(`SELECT id, file_name FROM photos WHERE place_id = ? AND id IN (${placeholders})`)
        .all(placeId, ...photoIds) as { id: number; file_name: string }[]
      const names = new Map(rows.map((row) => [row.id, row.file_name]))
      if (new Set(photoIds).size !== names.size || photoIds.some((id) => !names.has(id))) return null
      return photoIds.map((id) => names.get(id)!)
    },

    getItemPhotoFiles(itemId, photoIds) {
      if (!db.prepare('SELECT 1 FROM items WHERE id=?').get(itemId)) return null
      const rows = photoIds === undefined
        ? db.prepare('SELECT id, file_name FROM item_photos WHERE item_id=? ORDER BY id').all(itemId) as { id: number; file_name: string }[]
        : photoIds.length === 0 ? [] : db.prepare(`SELECT id, file_name FROM item_photos WHERE item_id=? AND id IN (${photoIds.map(() => '?').join(', ')})`).all(itemId, ...photoIds) as { id: number; file_name: string }[]
      const names = new Map(rows.map(({ id, file_name }) => [id, file_name]))
      if (photoIds && (new Set(photoIds).size !== names.size || photoIds.some((id) => !names.has(id)))) return null
      return photoIds ? photoIds.map((id) => names.get(id)!) : rows.map(({ file_name }) => file_name)
    },

    getItemPhotoFile(itemId, photoId) {
      const row = db.prepare('SELECT file_name FROM item_photos WHERE item_id=? AND id=?').get(itemId, photoId) as { file_name: string } | undefined
      return row?.file_name ?? null
    },

    addItemPhoto(itemId, fileName) {
      return db.transaction(() => {
        if (!db.prepare('SELECT 1 FROM items WHERE id=?').get(itemId)) return null
        db.prepare('INSERT INTO item_photos (item_id, file_name) VALUES (?, ?)').run(itemId, fileName)
        return getItem(itemId)
      })()
    },

    deleteItemPhoto(itemId, photoId) {
      return db.transaction(() => inventoryService.deleteItemPhoto(itemId, photoId))()
    },

    deletePhoto(id) {
      return db.transaction(() => inventoryService.deletePhoto(id))()
    },

    addItems(placeId, items) {
      if (!getPlaceRow.get(placeId)) return null
      const operation = db.transaction(() => inventoryService.apply({ type: 'add_items', input: { placeId, items } }))
      return operation().affectedEntities.filter((entity) => entity.entity === 'item').map(({ id }) => getItem(id)!).filter(Boolean)
    },

    updateItem(id, patch) {
      const changed = db.transaction(() => inventoryService.updateItem(id, patch))()
      return changed ? getItem(id) : null
    },

    deleteItem(id) {
      return db.transaction(() => inventoryService.deleteItem(id))()
    },

    isPhotoFileOwned(fileName) {
      return Boolean(db.prepare('SELECT 1 FROM photos WHERE file_name=? UNION ALL SELECT 1 FROM item_photos WHERE file_name=? LIMIT 1').get(fileName, fileName))
    },

    finishPhotoDeletion(fileName) {
      db.prepare('DELETE FROM photo_file_deletions WHERE file_name=? AND NOT EXISTS (SELECT 1 FROM photos WHERE file_name=?) AND NOT EXISTS (SELECT 1 FROM item_photos WHERE file_name=?)').run(fileName, fileName, fileName)
    },

    inventory() {
      return db.prepare('SELECT id, name, location, hint FROM places ORDER BY id')
        .all()
        .map((row) => {
          const place = row as PlaceRow
          return {
            id: place.id,
            name: place.name,
            location: place.location,
            hint: place.hint,
            items: (getItems.all(place.id) as ItemRow[]).map(toItem),
          }
        })
    },
  }
}
