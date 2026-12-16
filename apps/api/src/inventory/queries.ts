import type Database from 'better-sqlite3'
import type { PlaceDetails, PlaceSummary, ToolInputMap } from '@gde/contracts'
import type { Item } from '@gde/contracts'

interface PlaceRow { id: number; name: string; location: string; hint: string | null; itemCount: number }
interface ItemRow { id: number; place_id: number; name: string; details: string | null }
const contains = (value: string): string => `%${value.replace(/[\\%_]/gu, '\\$&')}%`
const asItem = (row: ItemRow): Item => ({ id: row.id, placeId: row.place_id, name: row.name, details: row.details })

export interface InventoryQueries {
  listPlaces(input: ToolInputMap['list_places']): { items: PlaceSummary[]; nextCursor: string | null }
  getPlacePage(input: ToolInputMap['get_place']): { place: Omit<PlaceDetails, 'items'>; items: Item[]; nextCursor: string | null } | null
  getItem(itemId: number): { item: Item; place: PlaceSummary } | null
  count(input: ToolInputMap['count_inventory']): { count: number; unit: 'records'; filters: Record<string, unknown> }
}

export function createInventoryQueries(db: Database.Database): InventoryQueries {
  const photoIds = db.prepare('SELECT id FROM photos WHERE place_id = ? ORDER BY id')
  const placesSelect = `SELECT p.id, p.name, p.location, p.hint, (SELECT COUNT(*) FROM items i WHERE i.place_id = p.id) AS itemCount FROM places p`
  const toSummary = (row: PlaceRow): PlaceSummary => ({ ...row, itemCount: Number(row.itemCount), photoIds: (photoIds.all(row.id) as { id: number }[]).map((photo) => photo.id) })

  return {
    listPlaces(input) {
      const where: string[] = []
      const values: unknown[] = []
      if (input.nameContains) { where.push("p.name LIKE ? ESCAPE '\\\\'"); values.push(contains(input.nameContains)) }
      if (input.locationContains) { where.push("p.location LIKE ? ESCAPE '\\\\'"); values.push(contains(input.locationContains)) }
      if (input.cursor) { where.push('p.id > ?'); values.push(Number(input.cursor)) }
      values.push(input.limit + 1)
      const rows = db.prepare(`${placesSelect}${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY p.id LIMIT ?`).all(...values) as PlaceRow[]
      const more = rows.length > input.limit
      const items = rows.slice(0, input.limit).map(toSummary)
      return { items, nextCursor: more ? String(items.at(-1)?.id) : null }
    },
    getPlacePage(input) {
      const row = db.prepare(`${placesSelect} WHERE p.id = ?`).get(input.placeId) as PlaceRow | undefined
      if (!row) return null
      const photos = (photoIds.all(row.id) as { id: number }[]).map((photo) => photo.id)
      const cursor = input.cursor ? Number(input.cursor) : 0
      const rows = db.prepare('SELECT id, place_id, name, details FROM items WHERE place_id = ? AND id > ? ORDER BY id LIMIT ?')
        .all(row.id, cursor, input.limit + 1) as ItemRow[]
      const more = rows.length > input.limit
      const items = rows.slice(0, input.limit).map(asItem)
      return { place: { id: row.id, name: row.name, location: row.location, hint: row.hint, photoIds: photos }, items, nextCursor: more ? String(items.at(-1)?.id) : null }
    },
    getItem(itemId) {
      const row = db.prepare('SELECT id, place_id, name, details FROM items WHERE id = ?').get(itemId) as ItemRow | undefined
      if (!row) return null
      const placeRow = db.prepare(`${placesSelect} WHERE p.id = ?`).get(row.place_id) as PlaceRow
      return { item: asItem(row), place: toSummary(placeRow) }
    },
    count(input) {
      let sql: string
      const values: unknown[] = []
      if (input.entity === 'items') {
        const where: string[] = []
        if (input.placeId !== undefined) { where.push('i.place_id = ?'); values.push(input.placeId) }
        if (input.locationContains) { where.push("p.location LIKE ? ESCAPE '\\\\'"); values.push(contains(input.locationContains)) }
        if (input.textContains) { where.push("(i.name LIKE ? ESCAPE '\\\\' OR COALESCE(i.details, '') LIKE ? ESCAPE '\\\\')"); values.push(contains(input.textContains), contains(input.textContains)) }
        sql = `SELECT COUNT(*) AS count FROM items i JOIN places p ON p.id = i.place_id${where.length ? ` WHERE ${where.join(' AND ')}` : ''}`
      } else {
        const where: string[] = []
        if (input.locationContains) { where.push("p.location LIKE ? ESCAPE '\\\\'"); values.push(contains(input.locationContains)) }
        if (input.textContains) { where.push("(p.name LIKE ? ESCAPE '\\\\' OR p.location LIKE ? ESCAPE '\\\\' OR COALESCE(p.hint, '') LIKE ? ESCAPE '\\\\')"); values.push(contains(input.textContains), contains(input.textContains), contains(input.textContains)) }
        sql = `SELECT COUNT(*) AS count FROM places p${where.length ? ` WHERE ${where.join(' AND ')}` : ''}`
      }
      const row = db.prepare(sql).get(...values) as { count: number }
      return { count: Number(row.count), unit: 'records', filters: input }
    },
  }
}
