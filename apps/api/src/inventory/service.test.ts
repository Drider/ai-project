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

  it('bumps the owning box revision when items are added or removed', () => {
    const db = openDatabase(':memory:')
    const service = createInventoryService(db)
    db.prepare('INSERT INTO places (name, location) VALUES (?, ?)').run('Коробка', 'шкаф')
    service.apply({ type: 'add_items', input: { placeId: 1, items: [{ name: 'Провод', details: null }] } })
    expect(db.prepare('SELECT revision FROM places WHERE id = 1').get()).toEqual({ revision: 2 })
    expect(service.deleteItem(1)).toBe(true)
    expect(db.prepare('SELECT revision FROM places WHERE id = 1').get()).toEqual({ revision: 3 })
    expect(service.deleteItem(1)).toBe(false)
    db.close()
  })

  it('emits index changes for both sides of a move', () => {
    const db = openDatabase(':memory:')
    const changes: unknown[] = []
    const service = createInventoryService(db, { onChanged: (batch) => changes.push(...batch) })
    db.prepare('INSERT INTO places (name, location) VALUES (?, ?)').run('A', 'шкаф')
    db.prepare('INSERT INTO places (name, location) VALUES (?, ?)').run('B', 'полка')
    db.prepare('INSERT INTO items (place_id, name) VALUES (1, ?)').run('Провод')
    service.apply({ type: 'move_item', input: { itemId: 1, targetPlaceId: 2 } })
    expect(changes).toContainEqual({ entity: 'item', id: 1, deleted: false, affectedPlaceIds: [1, 2] })
    expect(changes.filter((change) => (change as { entity?: string }).entity === 'place')).toHaveLength(2)
    db.close()
  })

  it('updates item fields and moves it in one manual operation', () => {
    const db = openDatabase(':memory:')
    const service = createInventoryService(db)
    db.prepare('INSERT INTO places (name, location) VALUES (?, ?)').run('A', 'шкаф')
    db.prepare('INSERT INTO places (name, location) VALUES (?, ?)').run('B', 'полка')
    db.prepare('INSERT INTO items (place_id, name) VALUES (1, ?)').run('Провод')
    expect(service.updateItem(1, { name: 'Кабель', placeId: 2 })).toEqual({ id: 1, placeId: 2, name: 'Кабель', details: null })
    expect(db.prepare('SELECT revision FROM items WHERE id = 1').get()).toEqual({ revision: 2 })
    expect(db.prepare('SELECT revision FROM places ORDER BY id').all()).toEqual([{ revision: 2 }, { revision: 2 }])
    db.close()
  })

  it('does not attach the same photo content to an item twice across searches', () => {
    const db = openDatabase(':memory:')
    const service = createInventoryService(db)
    db.prepare('INSERT INTO places (name, location) VALUES (?, ?)').run('Коробка', 'полка')
    db.prepare('INSERT INTO items (place_id, name) VALUES (1, ?)').run('Приёмник')
    const first = service.updateItemWithPhotos(1, {}, [{ fileName: 'first.jpg', sourceSearchId: 'search-a', sourcePhotoId: 'photo-a', contentHash: 'same-content' }])!
    const repeated = service.updateItemWithPhotos(1, {}, [{ fileName: 'second.jpg', sourceSearchId: 'search-b', sourcePhotoId: 'photo-b', contentHash: 'same-content' }])!

    expect(repeated.item.photoIds).toEqual(first.item.photoIds)
    expect(repeated.addedPhotoIds).toEqual([])
    expect(db.prepare('SELECT COUNT(*) AS count FROM item_photos WHERE item_id=1').get()).toEqual({ count: 1 })
    expect(db.prepare('SELECT revision FROM items WHERE id=1').get()).toEqual({ revision: 2 })
    db.close()
  })
})
