import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { openDatabase } from './db.ts'
import { createStore } from './store.ts'
import { createPhotoSearchRepository } from './photo-search/repository.ts'
import { createPhotoStorage } from './photos.ts'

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
    expect(second.pragma('user_version', { simple: true })).toBe(6)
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
    v3.exec('DROP TABLE assistant_conversation_photos; DROP TABLE photo_search_attachments; DROP TABLE photo_search_files; DROP TABLE photo_searches; PRAGMA user_version = 3')
    createStore(v3).createPlace({ name: 'Коробка RC', location: 'шкаф', hint: 'модель' })
    const inserted = v3.prepare('INSERT INTO items (place_id, name, details) VALUES (1, ?, ?)').run('Шестерня', '18T')
    const itemId = Number(inserted.lastInsertRowid)
    v3.prepare('INSERT INTO photos (place_id, file_name) VALUES (1, ?)').run('fixture.jpg')
    v3.prepare("INSERT INTO assistant_conversations (id, title, created_at, updated_at) VALUES ('old-chat', 'Тест', '2026-01-01', '2026-01-01')").run()
    v3.close()

    const migrated = openDatabase(path)
    expect(createStore(migrated).getPlace(1)?.items).toEqual([{ id: itemId, placeId: 1, name: 'Шестерня', details: '18T' }])
    expect(createStore(migrated).getPlace(1)?.photoIds).toEqual([1])
    expect(migrated.pragma('user_version', { simple: true })).toBe(6)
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
    db.exec('DROP TABLE assistant_conversation_photos; ALTER TABLE photo_searches DROP COLUMN continued_conversation_id; ALTER TABLE photo_searches DROP COLUMN question; ALTER TABLE photo_searches DROP COLUMN answer; PRAGMA user_version = 4')
    db.close()

    const migrated = openDatabase(path)
    expect(migrated.pragma('user_version', { simple: true })).toBe(6)
    expect(migrated.prepare('SELECT search_id, photo_id, position FROM photo_search_attachments').get()).toEqual(positionBefore)
    expect(createPhotoSearchRepository(migrated).photos('existing-search')).toEqual([photo])
    expect(migrated.prepare('SELECT question, answer FROM photo_searches WHERE id = ?').get('existing-search')).toEqual({ question: null, answer: null })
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
})
