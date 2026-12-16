import type Database from 'better-sqlite3'
import type {
  Item,
  ItemInput,
  ItemPatch,
  PlaceDetails,
  PlaceInput,
  PlacePatch,
  PlaceSummary,
} from '@gde/contracts'
import { createInventoryService } from './inventory/service.ts'

export interface InventoryPlace {
  id: number
  name: string
  location: string
  hint: string | null
  items: Item[]
}

export interface Store {
  listPlaces(): PlaceSummary[]
  getPlace(id: number): PlaceDetails | null
  createPlace(input: PlaceInput): PlaceDetails
  updatePlace(id: number, patch: PlacePatch): PlaceDetails | null
  deletePlace(id: number): string[] | null
  addPhoto(placeId: number, fileName: string): number | null
  getPhotoFile(id: number): string | null
  getPlacePhotoFiles(placeId: number, photoIds: number[]): string[] | null
  deletePhoto(id: number): string | null
  addItems(placeId: number, items: ItemInput[]): Item[] | null
  updateItem(id: number, patch: ItemPatch): Item | null
  deleteItem(id: number): boolean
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

function toItem(row: ItemRow): Item {
  return { id: row.id, placeId: row.place_id, name: row.name, details: row.details }
}

export function createStore(db: Database.Database): Store {
  const inventoryService = createInventoryService(db)
  const getPlaceRow = db.prepare('SELECT id, name, location, hint FROM places WHERE id = ?')
  const getItems = db.prepare('SELECT id, place_id, name, details FROM items WHERE place_id = ? ORDER BY id')
  const getPhotoIds = db.prepare('SELECT id FROM photos WHERE place_id = ? ORDER BY id')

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
      const result = inventoryService.apply({ type: 'create_place', input })
      return getPlace(result.affectedEntities[0]!.id)!
    },

    updatePlace(id, patch) {
      if (!getPlaceRow.get(id)) return null
      inventoryService.apply({ type: 'update_place', input: { placeId: id, patch } })
      return getPlace(id)
    },

    deletePlace(id) {
      return inventoryService.deletePlace(id)
    },

    addPhoto(placeId, fileName) {
      return inventoryService.addPhoto(placeId, fileName)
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

    deletePhoto(id) {
      return inventoryService.deletePhoto(id)
    },

    addItems(placeId, items) {
      if (!getPlaceRow.get(placeId)) return null
      const operation = db.transaction(() => inventoryService.apply({ type: 'add_items', input: { placeId, items } }))
      return operation().affectedEntities.filter((entity) => entity.entity === 'item').map(({ id }) => getItem(id)!).filter(Boolean)
    },

    updateItem(id, patch) {
      const existing = getItem(id)
      if (!existing) return null
      if (patch.placeId !== undefined) {
        if (!getPlaceRow.get(patch.placeId)) return null
        const operation = db.transaction(() => inventoryService.apply({ type: 'move_item', input: { itemId: id, targetPlaceId: patch.placeId! } }))
        operation()
        const { placeId: _placeId, ...textPatch } = patch
        if (Object.keys(textPatch).length) {
          const update = db.transaction(() => inventoryService.apply({ type: 'update_item', input: { itemId: id, patch: textPatch } }))
          update()
        }
        return getItem(id)
      }
      const update = db.transaction(() => inventoryService.apply({ type: 'update_item', input: { itemId: id, patch } }))
      update()
      return getItem(id)
    },

    deleteItem(id) {
      return inventoryService.deleteItem(id)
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
