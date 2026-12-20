import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createPhotoStorage } from '../src/photos.ts'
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
      INSERT INTO photo_searches (id, client_request_id, digest, expires_at, description, continued_conversation_id) VALUES ('chat-search', 'chat-client', 'chat-digest', 100, 'continued', '00000000-0000-4000-8000-000000000001');
      INSERT INTO photo_search_files (id, file_name) VALUES ('chat-photo', 'chat-photo.jpg');
      INSERT INTO photo_search_attachments (search_id, photo_id, position) VALUES ('chat-search', 'chat-photo', 0);
      INSERT INTO assistant_conversation_photos (conversation_id, photo_id, position) VALUES ('00000000-0000-4000-8000-000000000001', 'chat-photo', 0);
      INSERT INTO item_photos (item_id, file_name) VALUES (1, 'kept-item-photo.jpg');
    `)
    const sourceChatPhotos = createPhotoStorage(join(directory, 'photo-search-files'))
    await sourceChatPhotos.save(new Uint8Array([0xff, 0xd8, 0xff, 7]), 'image/jpeg').then((fileName) => {
      db.prepare('UPDATE photo_search_files SET file_name=? WHERE id=?').run(fileName, 'chat-photo')
    })
    const summary = await createDatabaseBackup(sourcePath, join(directory, 'backups'))
    expect(summary).toMatchObject({ integrity: 'ok', userVersion: 9, places: 1, items: 1, conversations: 1, conversationPhotos: 1 })
    const restored = openDatabase(summary.path)
    try {
      expect(restored.prepare('SELECT id FROM photo_searches').all()).toEqual([{ id: 'chat-search' }])
      expect(restored.prepare('SELECT id FROM photo_search_files').all()).toEqual([{ id: 'chat-photo' }])
      expect(restored.prepare('SELECT * FROM assistant_conversation_photos').all()).toHaveLength(1)
      expect(restored.prepare('SELECT file_name FROM item_photos').all()).toEqual([{ file_name: 'kept-item-photo.jpg' }])
      expect(restored.pragma('foreign_key_check')).toEqual([])
      const backupPhotoName = (restored.prepare('SELECT file_name FROM photo_search_files').get() as { file_name: string }).file_name
      const backupPhoto = await readFile(summary.conversationPhotosPath + '/' + backupPhotoName)
      expect(Array.from(backupPhoto)).toEqual([0xff, 0xd8, 0xff, 7])
      expect((db.prepare('SELECT id FROM photo_searches ORDER BY id').all() as { id: string }[]).map(({ id }) => id)).toEqual(['chat-search', 'search'])
    } finally {
      restored.close()
      db.close()
    }
  })
})
