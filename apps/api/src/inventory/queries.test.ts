import { describe, expect, it } from 'vitest'
import { openDatabase } from '../db.ts'
import { createInventoryQueries } from './queries.ts'

describe('InventoryQueries', () => {
  it('counts every matching item even when a search page is limited', () => {
    const db = openDatabase(':memory:')
    db.prepare('INSERT INTO places (name, location) VALUES (?, ?)').run('Коробка RC', 'шкаф')
    const insert = db.prepare('INSERT INTO items (place_id, name) VALUES (1, ?)')
    for (let index = 0; index < 25; index++) insert.run(`Провод ${index}`)
    const queries = createInventoryQueries(db)
    expect(queries.count({ entity: 'items', placeId: 1 }).count).toBe(25)
    expect(queries.listPlaces({ limit: 10 }).items).toHaveLength(1)
    db.close()
  })
})
