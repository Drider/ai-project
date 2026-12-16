import { describe, expect, it } from 'vitest'
import { openDatabase } from '../db.ts'
import { createInventoryService } from './service.ts'

describe('InventoryService revisions', () => {
  it('bumps the item and both box revisions when moving an item', () => {
    const db = openDatabase(':memory:')
    const service = createInventoryService(db)
    db.prepare('INSERT INTO places (name, location) VALUES (?, ?)').run('Исходная', 'шкаф')
    db.prepare('INSERT INTO places (name, location) VALUES (?, ?)').run('Новая', 'полка')
    db.prepare('INSERT INTO items (place_id, name) VALUES (1, ?)').run('Провод')

    service.apply({ type: 'move_item', input: { itemId: 1, targetPlaceId: 2 } })

    expect(db.prepare('SELECT place_id, revision FROM items WHERE id = 1').get()).toEqual({ place_id: 2, revision: 2 })
    expect(db.prepare('SELECT revision FROM places ORDER BY id').all()).toEqual([{ revision: 2 }, { revision: 2 }])
    db.close()
  })

  it('returns dependency revisions for stale-change detection', () => {
    const db = openDatabase(':memory:')
    const service = createInventoryService(db)
    db.prepare('INSERT INTO places (name, location) VALUES (?, ?)').run('Исходная', 'шкаф')
    db.prepare('INSERT INTO places (name, location) VALUES (?, ?)').run('Новая', 'полка')
    db.prepare('INSERT INTO items (place_id, name) VALUES (1, ?)').run('Провод')
    expect(service.snapshot({ type: 'move_item', input: { itemId: 1, targetPlaceId: 2 } })).toEqual([
      { entity: 'item', id: 1, revision: 1 },
      { entity: 'place', id: 1, revision: 1 },
      { entity: 'place', id: 2, revision: 1 },
    ])
    db.close()
  })
})
