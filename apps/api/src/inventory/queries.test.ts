import { describe, expect, it } from 'vitest'
import { openDatabase } from '../db.ts'
import { createInventoryQueries } from './queries.ts'
import { createAssistantFixture } from '../testing/assistant-fixtures.ts'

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

  it('treats wildcard characters as literal filter text', () => {
    const db = openDatabase(':memory:')
    db.prepare('INSERT INTO places (name, location) VALUES (?, ?)').run('Коробка%', 'шкаф')
    db.prepare('INSERT INTO places (name, location) VALUES (?, ?)').run('Коробка RC', 'полка')
    const queries = createInventoryQueries(db)
    expect(queries.listPlaces({ nameContains: '%', limit: 10 }).items.map((place) => place.name)).toEqual(['Коробка%'])
    db.close()
  })

  it('shares one database across the store, operation service, and query layer', () => {
    const fixture = createAssistantFixture()
    fixture.store.createPlace({ name: 'Коробка RC', location: 'шкаф', hint: null })
    fixture.store.addItems(1, [{ name: 'Шестерня', details: null }])
    expect(fixture.queries.getItem(1)?.item.name).toBe('Шестерня')
    expect(fixture.inventory.getItemVersioned(1)?.revision).toBe(1)
    fixture.close()
  })
})
