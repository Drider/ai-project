import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { afterEach, describe, expect, it } from 'vitest'
import { openDatabase } from './db.ts'
import { createStore } from './store.ts'
import { createPhotoSearchRepository } from './photo-search/repository.ts'
import { createPhotoStorage } from './photos.ts'
import { createAssistantRepository } from './assistant/repository.ts'

let directory = ''

afterEach(async () => {
  if (directory) await rm(directory, { recursive: true, force: true })
  directory = ''
})

describe('SQLite database', () => {
  it('сохраняет данные при повторном открытии и применяет миграции один раз', async () => {
    directory = await mkdtemp(join(tmpdir(), 'gde-db-'))
    const path = join(directory, 'inventory.sqlite')
    const first = openDatabase(path)
    createStore(first).createPlace({ name: 'Коробка', location: 'шкаф', hint: null })
    first.prepare('INSERT INTO items (place_id, name) VALUES (1, ?)').run('Шестерня')
    first.close()

    const second = openDatabase(path)
    expect(createStore(second).listPlaces()).toHaveLength(1)
    expect(second.pragma('user_version', { simple: true })).toBe(10)
    expect(second.prepare('SELECT revision FROM places WHERE id = 1').get()).toEqual({ revision: 1 })
    expect(second.prepare('SELECT revision FROM items WHERE id = 1').get()).toEqual({ revision: 1 })
    expect(second.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'assistant_conversations'").get()).toEqual({ name: 'assistant_conversations' })
    expect(second.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'rag_jobs'").get()).toEqual({ name: 'rag_jobs' })
    expect(second.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'ai_attempts'").get()).toEqual({ name: 'ai_attempts' })
    expect(second.prepare('SELECT question, answer FROM photo_searches LIMIT 1').columns().map(({ name }) => name)).toEqual(['question', 'answer'])
    second.close()
  })

  it('migrates a populated v3 database without changing its records', async () => {
    directory = await mkdtemp(join(tmpdir(), 'gde-db-v3-'))
    const path = join(directory, 'inventory.sqlite')
    const v3 = openDatabase(path)
    v3.exec('DROP TABLE assistant_conversation_photos; DROP TABLE photo_search_attachments; DROP TABLE photo_search_files; DROP TABLE photo_searches')
    createStore(v3).createPlace({ name: 'Коробка RC', location: 'шкаф', hint: 'модель' })
    const inserted = v3.prepare('INSERT INTO items (place_id, name, details) VALUES (1, ?, ?)').run('Шестерня', '18T')
    const itemId = Number(inserted.lastInsertRowid)
    v3.prepare('INSERT INTO photos (place_id, file_name) VALUES (1, ?)').run('fixture.jpg')
    v3.prepare("INSERT INTO assistant_conversations (id, title, created_at, updated_at) VALUES ('old-chat', 'Тест', '2026-01-01', '2026-01-01')").run()
    v3.exec('DROP TABLE photo_item_actions; DROP TABLE item_photos; DROP TABLE photo_file_deletions; PRAGMA user_version = 3')
    v3.close()

    const migrated = openDatabase(path)
    expect(createStore(migrated).getPlace(1)?.items).toEqual([{ id: itemId, placeId: 1, name: 'Шестерня', details: '18T', photoIds: [] }])
    expect(createStore(migrated).getPlace(1)?.photoIds).toEqual([1])
    expect(migrated.pragma('user_version', { simple: true })).toBe(10)
    expect(migrated.prepare('SELECT title FROM assistant_conversations WHERE id = ?').get('old-chat')).toEqual({ title: 'Тест' })
    expect(migrated.pragma('foreign_key_check')).toEqual([])
    migrated.close()
  })

  it('migrates v4 photo-search relations while preserving real attachment rows', async () => {
    directory = await mkdtemp(join(tmpdir(), 'gde-db-v4-photo-'))
    const path = join(directory, 'inventory.sqlite')
    const db = openDatabase(path)
    const repo = createPhotoSearchRepository(db)
    repo.create({ id: 'existing-search', clientRequestId: 'old-request', digest: 'digest', expiresAt: Date.now() + 60_000 })
    const photo = (await repo.savePhotos('existing-search', createPhotoStorage(join(directory, 'photos')), [{ bytes: new Uint8Array([0xff, 0xd8, 0xff]), mediaType: 'image/jpeg' }]))[0]!
    const positionBefore = db.prepare('SELECT search_id, photo_id, position FROM photo_search_attachments').get()
    db.exec('DROP TABLE photo_item_actions; DROP TABLE item_photos; DROP TABLE photo_file_deletions; DROP TABLE assistant_conversation_photos; ALTER TABLE photo_searches DROP COLUMN continued_conversation_id; ALTER TABLE photo_searches DROP COLUMN question; ALTER TABLE photo_searches DROP COLUMN answer; PRAGMA user_version = 4')
    db.close()

    const migrated = openDatabase(path)
    expect(migrated.pragma('user_version', { simple: true })).toBe(10)
    expect(migrated.prepare('SELECT search_id, photo_id, position FROM photo_search_attachments').get()).toEqual(positionBefore)
    expect(createPhotoSearchRepository(migrated).photos('existing-search')).toEqual([photo])
    expect(migrated.prepare('SELECT question, answer FROM photo_searches WHERE id = ?').get('existing-search')).toEqual({ question: null, answer: null })
    migrated.close()
  })

  it('migrates populated v5 question, answer, and ordered photo links', async () => {
    directory = await mkdtemp(join(tmpdir(), 'gde-db-v5-photo-question-'))
    const path = join(directory, 'inventory.sqlite')
    const v5 = openDatabase(path)
    const searches = createPhotoSearchRepository(v5)
    const search = searches.create({ id: 'v5-search', clientRequestId: 'v5-request', digest: 'digest', expiresAt: Date.now() + 60_000, question: 'Где такой приёмник?' })
    const stored = await searches.savePhotos(search.id, createPhotoStorage(join(directory, 'photo-search-files')), [
      { bytes: new Uint8Array([0xff, 0xd8, 0xff, 1]), mediaType: 'image/jpeg' },
      { bytes: new Uint8Array([0xff, 0xd8, 0xff, 2]), mediaType: 'image/jpeg' },
    ])
    v5.prepare('UPDATE photo_searches SET answer=? WHERE id=?').run('На верхней полке.', search.id)
    const before = v5.prepare('SELECT photo_id, position FROM photo_search_attachments WHERE search_id=? ORDER BY position').all(search.id)
    v5.exec('DROP TABLE photo_file_deletions; DROP TABLE photo_item_actions; DROP TABLE item_photos; DROP TABLE assistant_conversation_photos; ALTER TABLE photo_searches DROP COLUMN continued_conversation_id; PRAGMA user_version = 5')
    v5.close()

    const migrated = openDatabase(path)

    expect(migrated.pragma('user_version', { simple: true })).toBe(10)
    expect(migrated.prepare('SELECT question, answer FROM photo_searches WHERE id=?').get(search.id)).toEqual({ question: 'Где такой приёмник?', answer: 'На верхней полке.' })
    expect(migrated.prepare('SELECT photo_id, position FROM photo_search_attachments WHERE search_id=? ORDER BY position').all(search.id)).toEqual(before)
    expect(createPhotoSearchRepository(migrated).photos(search.id).map(({ id }) => id)).toEqual(stored.map(({ id }) => id))
    expect(migrated.pragma('foreign_key_check')).toEqual([])
    migrated.close()
  })



  it('migrates a populated v6 database and preserves box, item, search, and conversation photo links', async () => {
    directory = await mkdtemp(join(tmpdir(), 'gde-db-v6-item-photos-'))
    const path = join(directory, 'inventory.sqlite')
    const v6 = openDatabase(path)
    const store = createStore(v6)
    const place = store.createPlace({ name: 'Инструменты', location: 'полка', hint: null })
    const item = store.addItems(place.id, [{ name: 'Щипцы', details: 'синие ручки' }])![0]!
    const boxPhoto = store.addPhoto(place.id, 'box.jpg')!
    const assistant = createAssistantRepository(v6, { now: () => '2026-12-20T09:00:00.000Z' })
    const searches = createPhotoSearchRepository(v6)
    const search = searches.create({ id: randomUUID(), clientRequestId: 'old-request', digest: 'digest', expiresAt: Date.parse('2026-12-20T09:30:00Z') })
    const sourcePhotos = createPhotoStorage(join(directory, 'search-photos'))
    const source = (await searches.savePhotos(search.id, sourcePhotos, [{ bytes: new Uint8Array([0xff, 0xd8, 0xff]), mediaType: 'image/jpeg' }]))[0]!
    const continued = searches.continueSearch(search.id, Date.parse('2026-12-20T09:00:00Z'), () => assistant.createConversationFromPhotoSearch({
      type: 'photo_search', searchId: search.id, photoIds: [source.id], candidates: [], state: 'unreadable', selectedId: null,
      query: null, question: null, answer: null, matches: [],
    }).id)
    expect(continued.kind).toBe('created')
    const before = v6.prepare('SELECT conversation_id, photo_id, position FROM assistant_conversation_photos').all()
    v6.exec('DROP TABLE photo_item_actions; DROP TABLE item_photos; DROP TABLE photo_file_deletions; PRAGMA user_version = 6')
    v6.close()

    const migrated = openDatabase(path)
    expect(migrated.pragma('user_version', { simple: true })).toBe(10)
    expect(migrated.prepare('SELECT id, place_id, file_name FROM photos').all()).toEqual([{ id: boxPhoto, place_id: place.id, file_name: 'box.jpg' }])
    expect(migrated.prepare('SELECT id, place_id, name, details FROM items').all()).toEqual([{ id: item.id, place_id: place.id, name: 'Щипцы', details: 'синие ручки' }])
    expect(migrated.prepare('SELECT conversation_id, photo_id, position FROM assistant_conversation_photos').all()).toEqual(before)
    expect(migrated.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='item_photos'").get()).toEqual({ name: 'item_photos' })
    expect(migrated.prepare('PRAGMA foreign_key_check').all()).toEqual([])
    migrated.close()
  })

  it('migrates populated v7 item photos and a pending photo action', async () => {
    directory = await mkdtemp(join(tmpdir(), 'gde-db-v7-photo-actions-'))
    const path = join(directory, 'inventory.sqlite')
    const v7 = openDatabase(path)
    const store = createStore(v7)
    const place = store.createPlace({ name: 'Инструменты', location: 'полка', hint: null })
    const item = store.addItems(place.id, [{ name: 'Приёмник', details: 'P6F V5' }])![0]!
    const conversation = createAssistantRepository(v7, { now: () => '2026-12-20T09:00:00.000Z' }).createConversation()
    const searches = createPhotoSearchRepository(v7)
    const search = searches.create({ id: 'v7-search', clientRequestId: 'v7-request', digest: 'digest', expiresAt: Date.now() + 60_000 })
    const source = (await searches.savePhotos(search.id, createPhotoStorage(join(directory, 'photo-search-files')), [
      { bytes: new Uint8Array([0xff, 0xd8, 0xff, 3]), mediaType: 'image/jpeg' },
    ]))[0]!
    v7.prepare('INSERT INTO item_photos (item_id, file_name) VALUES (?, ?)').run(item.id, 'kept-item-photo.jpg')
    v7.prepare(`INSERT INTO photo_item_actions (id, client_request_id, request_digest, search_id, conversation_id, candidate_id, place_id,
      place_revision, name, details, photo_ids_json, preview_json, status, expires_at, receipt_json, error_json, created_at, updated_at)
      VALUES ('v7-action', 'v7-action-request', 'request-digest', ?, ?, 'candidate', ?, 1, 'Новый предмет', NULL, ?, '{}', 'pending',
        '2026-12-20T09:30:00.000Z', NULL, NULL, '2026-12-20T09:00:00.000Z', '2026-12-20T09:00:00.000Z')`)
      .run(search.id, conversation.id, place.id, JSON.stringify([source.id]))
    v7.exec(`DROP TABLE photo_file_deletions;
      DROP INDEX IF EXISTS item_photos_source_unique_idx;
      DROP INDEX IF EXISTS item_photos_content_unique_idx;
      ALTER TABLE item_photos DROP COLUMN source_search_id;
      ALTER TABLE item_photos DROP COLUMN source_photo_id;
      ALTER TABLE item_photos DROP COLUMN content_sha256;
      ALTER TABLE photo_item_actions DROP COLUMN item_id;
      ALTER TABLE photo_item_actions DROP COLUMN item_revision;
      PRAGMA user_version = 7`)
    v7.close()

    const migrated = openDatabase(path)

    expect(migrated.pragma('user_version', { simple: true })).toBe(10)
    expect(migrated.prepare('SELECT item_id, file_name FROM item_photos').all()).toEqual([{ item_id: item.id, file_name: 'kept-item-photo.jpg' }])
    expect(migrated.prepare('SELECT id, conversation_id, status, item_id, item_revision FROM photo_item_actions').get()).toEqual({
      id: 'v7-action', conversation_id: conversation.id, status: 'pending', item_id: null, item_revision: null,
    })
    expect(migrated.pragma('foreign_key_check')).toEqual([])
    migrated.close()
  })

  it('refuses to open a database from a future schema version', async () => {
    directory = await mkdtemp(join(tmpdir(), 'gde-db-future-'))
    const path = join(directory, 'inventory.sqlite')
    const db = openDatabase(path)
    db.pragma('user_version = 99')
    db.close()
    expect(() => openDatabase(path)).toThrow('Версия базы данных новее поддерживаемой.')
  })

  it('migrates v8 photo actions while preserving linked item photos', async () => {
    directory = await mkdtemp(join(tmpdir(), 'gde-db-v8-photo-update-'))
    const path = join(directory, 'inventory.sqlite')
    const v8 = openDatabase(path)
    const store = createStore(v8)
    const place = store.createPlace({ name: 'Инструменты', location: 'полка', hint: null })
    const item = store.addItems(place.id, [{ name: 'Приёмник', details: 'Старая заметка' }])![0]!
    v8.prepare('INSERT INTO item_photos (item_id, file_name) VALUES (?, ?)').run(item.id, 'existing-item-photo.jpg')
    v8.prepare(`INSERT INTO photo_item_actions (id, client_request_id, request_digest, search_id, candidate_id, place_id, place_revision,
      name, details, photo_ids_json, preview_json, status, expires_at, created_at, updated_at)
      VALUES ('old-action', 'old-request', 'digest', 'search', 'candidate', ?, 1, 'Новая вещь', NULL, '[]', '{}', 'pending',
        '2026-12-20T09:30:00.000Z', '2026-12-20T09:00:00.000Z', '2026-12-20T09:00:00.000Z')`).run(place.id)
    const itemPhotoColumns = (v8.prepare('PRAGMA table_info(item_photos)').all() as { name: string }[]).map(({ name }) => name)
    const actionColumns = (v8.prepare('PRAGMA table_info(photo_item_actions)').all() as { name: string }[]).map(({ name }) => name)
    if (itemPhotoColumns.includes('source_search_id')) {
      v8.exec(`DROP INDEX IF EXISTS item_photos_source_unique_idx;
        DROP INDEX IF EXISTS item_photos_content_unique_idx;
        ALTER TABLE item_photos DROP COLUMN source_search_id;
        ALTER TABLE item_photos DROP COLUMN source_photo_id;
        ALTER TABLE item_photos DROP COLUMN content_sha256;`)
    }
    if (actionColumns.includes('item_id')) v8.exec('ALTER TABLE photo_item_actions DROP COLUMN item_id; ALTER TABLE photo_item_actions DROP COLUMN item_revision;')
    v8.pragma('user_version = 8')
    v8.close()

    const migrated = openDatabase(path)
    expect(migrated.pragma('user_version', { simple: true })).toBe(10)
    expect(migrated.prepare('SELECT item_id, file_name, source_search_id, source_photo_id, content_sha256 FROM item_photos').all()).toEqual([
      { item_id: item.id, file_name: 'existing-item-photo.jpg', source_search_id: null, source_photo_id: null, content_sha256: null },
    ])
    expect(migrated.prepare('SELECT id, item_id, item_revision, status FROM photo_item_actions').get()).toEqual({ id: 'old-action', item_id: null, item_revision: null, status: 'pending' })
    expect(createStore(migrated).getPlace(place.id)?.items[0]?.photoIds).toHaveLength(1)
    expect(migrated.prepare('PRAGMA foreign_key_check').all()).toEqual([])
    migrated.close()
  })
})
