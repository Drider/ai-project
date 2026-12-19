import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { openDatabase } from '../src/db.ts'
import { createDatabaseBackup } from './backup-database.ts'

const directories: string[] = []
afterEach(async () => { for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true }) })

describe('SQLite online backup CLI', () => {
  it('backs up WAL data and verifies inventory plus assistant history in another process', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'gde-backup-test-'))
    directories.push(directory)
    const sourcePath = join(directory, 'source.sqlite')
    const db = openDatabase(sourcePath)
    db.prepare('INSERT INTO places (name, location) VALUES (?, ?)').run('Коробка', 'шкаф')
    db.prepare('INSERT INTO items (place_id, name) VALUES (1, ?)').run('Шестерня')
    db.prepare('INSERT INTO assistant_conversations (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)').run('00000000-0000-4000-8000-000000000001', 'Тест', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')
    db.prepare('INSERT INTO assistant_turns (id, conversation_id, client_request_id, request_hash, input_json, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run('00000000-0000-4000-8000-000000000002', '00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000003', 'hash', '{}', 'completed', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')
    db.exec(`
      INSERT INTO photo_searches (id, client_request_id, digest, expires_at, description) VALUES ('search', 'client', 'digest', 100, 'transient');
      INSERT INTO photo_search_files (id, file_name) VALUES ('photo', 'temporary.jpg');
      INSERT INTO photo_search_attachments (search_id, photo_id, position) VALUES ('search', 'photo', 0);
    `)
    const summary = await createDatabaseBackup(sourcePath, join(directory, 'backups'))
    expect(summary).toMatchObject({ integrity: 'ok', userVersion: 4, places: 1, items: 1, conversations: 1 })
    const restored = openDatabase(summary.path)
    try {
      expect(restored.prepare('SELECT * FROM photo_searches').all()).toEqual([])
      expect(restored.prepare('SELECT * FROM photo_search_files').all()).toEqual([])
      expect(db.prepare('SELECT id FROM photo_searches').all()).toEqual([{ id: 'search' }])
    } finally {
      restored.close()
      db.close()
    }
  })
})
