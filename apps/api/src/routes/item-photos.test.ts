import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Hono } from 'hono'
import { openDatabase } from '../db.ts'
import { createPhotoStorage } from '../photos.ts'
import { createStore } from '../store.ts'
import { createTestApp } from '../testing.ts'
import { createItemRoutes } from './items.ts'
import { createItemPhotoRoutes } from './item-photos.ts'
import { createPermanentPhotoCleanup } from '../photo-cleanup.ts'

const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 1, 2, 3])
let directory = ''
let db: ReturnType<typeof openDatabase> | undefined

afterEach(async () => {
  db?.close()
  db = undefined
  if (directory) await rm(directory, { recursive: true, force: true })
  directory = ''
})

describe('item photo routes', () => {
  it('keeps item photos on the item when it moves, separate from the box photo', async () => {
    directory = await mkdtemp(join(tmpdir(), 'gde-item-photos-'))
    db = openDatabase(':memory:')
    const store = createStore(db)
    const photos = createPhotoStorage(join(directory, 'files'))
    const source = store.createPlace({ name: 'Коробка A', location: 'Полка 1', hint: null })
    const target = store.createPlace({ name: 'Коробка B', location: 'Полка 2', hint: null })
    const [item] = store.addItems(source.id, [{ name: 'Щипцы', details: 'Синие ручки' }])!
    const boxFile = await photos.save(jpeg, 'image/jpeg')
    const boxPhotoId = store.addPhoto(source.id, boxFile)!
    const itemFile = await photos.save(jpeg, 'image/jpeg')
    db.prepare('INSERT INTO item_photos (item_id, file_name) VALUES (?, ?)').run(item!.id, itemFile)
    const itemPhotoId = Number((db.prepare('SELECT id FROM item_photos WHERE item_id=?').get(item!.id) as { id: number }).id)
    const app = new Hono().route('/', createItemPhotoRoutes(store, photos)).route('/', createItemRoutes(store, photos))

    const moved = store.updateItem(item!.id, { placeId: target.id })
    expect(moved?.placeId).toBe(target.id)
    expect(store.getPlace(source.id)?.photoIds).toEqual([boxPhotoId])
    expect(store.getPlace(source.id)?.items).toEqual([])
    expect(store.getPlace(target.id)?.items[0]?.photoIds).toEqual([itemPhotoId])
    const loaded = await app.request(`/items/${item!.id}/photos/${itemPhotoId}/file`)
    expect(loaded.status).toBe(200)
    expect(loaded.headers.get('cache-control')).toBe('no-store')
    expect(loaded.headers.get('content-type')).toBe('image/jpeg')
    expect(new Uint8Array(await loaded.arrayBuffer())).toEqual(jpeg)
    expect(await photos.getUsedBytes()).toBe(jpeg.byteLength * 2)
  })

  it('deletes only the requested item photo and removes item photo files with the item', async () => {
    directory = await mkdtemp(join(tmpdir(), 'gde-item-photos-'))
    db = openDatabase(':memory:')
    const store = createStore(db)
    const photos = createPhotoStorage(join(directory, 'files'))
    const place = store.createPlace({ name: 'Коробка', location: 'Полка', hint: null })
    const [item] = store.addItems(place.id, [{ name: 'Щипцы', details: null }])!
    const boxFile = await photos.save(jpeg, 'image/jpeg')
    const boxPhotoId = store.addPhoto(place.id, boxFile)!
    const itemFile = await photos.save(jpeg, 'image/jpeg')
    db.prepare('INSERT INTO item_photos (item_id, file_name) VALUES (?, ?)').run(item!.id, itemFile)
    const itemPhotoId = Number((db.prepare('SELECT id FROM item_photos WHERE item_id=?').get(item!.id) as { id: number }).id)
    const app = new Hono().route('/', createItemPhotoRoutes(store, photos)).route('/', createItemRoutes(store, photos))

    const deleted = await app.request(`/items/${item!.id}/photos/${itemPhotoId}`, { method: 'DELETE' })
    expect(deleted.status).toBe(204)
    expect(await photos.getUsedBytes()).toBe(jpeg.byteLength)
    expect(store.getPlace(place.id)?.photoIds).toEqual([boxPhotoId])
    expect(store.getPlace(place.id)?.items[0]?.photoIds).toEqual([])

    const secondItemFile = await photos.save(jpeg, 'image/jpeg')
    db.prepare('INSERT INTO item_photos (item_id, file_name) VALUES (?, ?)').run(item!.id, secondItemFile)
    expect(await photos.getUsedBytes()).toBe(jpeg.byteLength * 2)
    const deletedItem = await app.request(`/items/${item!.id}`, { method: 'DELETE' })
    expect(deletedItem.status).toBe(204)
    expect(await photos.getUsedBytes()).toBe(jpeg.byteLength)
  })

  it('returns not found for a photo owned by a different item', async () => {
    directory = await mkdtemp(join(tmpdir(), 'gde-item-photos-'))
    db = openDatabase(':memory:')
    const store = createStore(db)
    const photos = createPhotoStorage(join(directory, 'files'))
    const place = store.createPlace({ name: 'Коробка', location: 'Полка', hint: null })
    const [first, second] = store.addItems(place.id, [{ name: 'Первый', details: null }, { name: 'Второй', details: null }])!
    const file = await photos.save(jpeg, 'image/jpeg')
    db.prepare('INSERT INTO item_photos (item_id, file_name) VALUES (?, ?)').run(first!.id, file)
    const photoId = Number((db.prepare('SELECT id FROM item_photos WHERE item_id=?').get(first!.id) as { id: number }).id)
    const app = new Hono().route('/', createItemPhotoRoutes(store, photos))
    expect((await app.request(`/items/${second!.id}/photos/${photoId}/file`)).status).toBe(404)
    expect((await app.request(`/items/${second!.id}/photos/${photoId}`, { method: 'DELETE' })).status).toBe(404)
  })

  it('retries permanent file deletion after the filesystem fails once', async () => {
    directory = await mkdtemp(join(tmpdir(), 'gde-item-photos-retry-'))
    db = openDatabase(':memory:')
    const store = createStore(db)
    const photos = createPhotoStorage(join(directory, 'files'))
    const place = store.createPlace({ name: 'Коробка', location: 'Полка', hint: null })
    const [item] = store.addItems(place.id, [{ name: 'Щипцы', details: null }])!
    const fileName = await photos.save(jpeg, 'image/jpeg')
    db.prepare('INSERT INTO item_photos (item_id, file_name) VALUES (?, ?)').run(item!.id, fileName)
    const photoId = Number((db.prepare('SELECT id FROM item_photos WHERE item_id=?').get(item!.id) as { id: number }).id)
    let failOnce = true
    const flakyPhotos = {
      ...photos,
      async remove(name: string) {
        if (failOnce) { failOnce = false; throw new Error('disk_busy') }
        await photos.remove(name)
      },
    }
    const app = new Hono().route('/', createItemPhotoRoutes(store, flakyPhotos))

    const response = await app.request(`/items/${item!.id}/photos/${photoId}`, { method: 'DELETE' })
    expect(response.status).toBe(204)
    expect(await photos.getUsedBytes()).toBe(jpeg.byteLength)
    expect(db.prepare('SELECT file_name FROM photo_file_deletions').all()).toEqual([{ file_name: fileName }])

    await createPermanentPhotoCleanup(db, photos).run()
    expect(await photos.getUsedBytes()).toBe(0)
    expect(db.prepare('SELECT file_name FROM photo_file_deletions').all()).toEqual([])
  })

  it('scans and removes a permanent photo orphan left by an interrupted action', async () => {
    directory = await mkdtemp(join(tmpdir(), 'gde-item-photos-orphan-'))
    db = openDatabase(':memory:')
    const photos = createPhotoStorage(join(directory, 'files'))
    await photos.save(jpeg, 'image/jpeg')

    await createPermanentPhotoCleanup(db, photos).run(true)
    expect(await photos.getUsedBytes()).toBe(0)
    expect(db.prepare('SELECT file_name FROM photo_file_deletions').all()).toEqual([])
  })

  it('removes box and item photos when deleting the box', async () => {
    directory = await mkdtemp(join(tmpdir(), 'gde-item-photos-'))
    db = openDatabase(':memory:')
    const store = createStore(db)
    const photos = createPhotoStorage(join(directory, 'files'))
    const place = store.createPlace({ name: 'Коробка', location: 'Полка', hint: null })
    const [item] = store.addItems(place.id, [{ name: 'Щипцы', details: null }])!
    const boxFile = await photos.save(jpeg, 'image/jpeg')
    store.addPhoto(place.id, boxFile)
    const itemFile = await photos.save(jpeg, 'image/jpeg')
    db.prepare('INSERT INTO item_photos (item_id, file_name) VALUES (?, ?)').run(item!.id, itemFile)
    const app = createTestApp({ store, photos })

    const deleted = await app.request(`/api/places/${place.id}`, {
      method: 'DELETE', headers: { Authorization: 'Bearer gde-test-token-123456789012345678901234' },
    })
    expect(deleted.status).toBe(204)
    expect(store.getPlace(place.id)).toBeNull()
    expect(await photos.getUsedBytes()).toBe(0)
  })
})
