import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { openDatabase } from './db.ts'
import { createStore } from './store.ts'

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
    expect(second.pragma('user_version', { simple: true })).toBe(3)
    expect(second.prepare('SELECT revision FROM places WHERE id = 1').get()).toEqual({ revision: 1 })
    expect(second.prepare('SELECT revision FROM items WHERE id = 1').get()).toEqual({ revision: 1 })
    expect(second.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'assistant_conversations'").get()).toEqual({ name: 'assistant_conversations' })
    expect(second.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'rag_jobs'").get()).toEqual({ name: 'rag_jobs' })
    expect(second.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'ai_attempts'").get()).toEqual({ name: 'ai_attempts' })
    second.close()
  })

  it('migrates a populated v1 database without changing its records', async () => {
    directory = await mkdtemp(join(tmpdir(), 'gde-db-v1-'))
    const path = join(directory, 'inventory.sqlite')
    const legacy = openDatabase(':memory:')
    legacy.exec('PRAGMA user_version = 1')
    const v1 = openDatabase(path)
    createStore(v1).createPlace({ name: 'Коробка RC', location: 'шкаф', hint: 'модель' })
    const inserted = v1.prepare('INSERT INTO items (place_id, name, details) VALUES (1, ?, ?)').run('Шестерня', '18T')
    const itemId = Number(inserted.lastInsertRowid)
    v1.prepare('INSERT INTO photos (place_id, file_name) VALUES (1, ?)').run('fixture.jpg')
    v1.close()

    const migrated = openDatabase(path)
    expect(createStore(migrated).getPlace(1)?.items).toEqual([{ id: itemId, placeId: 1, name: 'Шестерня', details: '18T' }])
    expect(createStore(migrated).getPlace(1)?.photoIds).toEqual([1])
    expect(migrated.pragma('user_version', { simple: true })).toBe(3)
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
