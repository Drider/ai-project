import { access, cp, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createPhotoStorage } from '../src/photos.ts'
import { createPermanentPhotoCleanup } from '../src/photo-cleanup.ts'
import { afterEach, describe, expect, it } from 'vitest'
import { openDatabase } from '../src/db.ts'
import { createAssistantRepository } from '../src/assistant/repository.ts'
import { createPhotoSearchCleanup } from '../src/photo-search/cleanup.ts'
import { createPhotoSearchRepository } from '../src/photo-search/repository.ts'
import { createStore } from '../src/store.ts'
import { createDatabaseBackup, verifyDatabaseBackup } from './backup-database.ts'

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
    expect(summary).toMatchObject({ integrity: 'ok', userVersion: 10, places: 1, items: 1, conversations: 1, conversationPhotos: 1 })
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

it('backs up the populated v3 schema before upgrading to photo search', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'gde-backup-v3-'))
  directories.push(directory)
  const source = join(directory, 'inventory.sqlite')
  const db = openDatabase(source)
  try {
    db.exec(`
      DROP TABLE photo_item_actions;
      DROP TABLE item_photos;
      DROP TABLE photo_file_deletions;
      DROP TABLE assistant_conversation_photos;
      DROP TABLE photo_search_attachments;
      DROP TABLE photo_search_files;
      DROP TABLE photo_searches;
      PRAGMA user_version = 3;
      INSERT INTO places (name, location) VALUES ('Инструменты', 'Шкаф');
      INSERT INTO items (place_id, name) VALUES (1, 'Ножницы');
    `)
  } finally { db.close() }
  await expect(createDatabaseBackup(source, join(directory, 'backups'))).resolves.toMatchObject({
    integrity: 'ok', userVersion: 3, places: 1, items: 1, conversationPhotos: 0,
  })
  await expect(access(source + '.photo-search-files')).rejects.toThrow()
})

it('rejects a v10 database that is missing a required photo table', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'gde-backup-invalid-v10-'))
  directories.push(directory)
  const source = join(directory, 'inventory.sqlite')
  const db = openDatabase(source)
  db.exec('DROP TABLE assistant_conversation_photos')
  db.close()

  expect(() => verifyDatabaseBackup(source)).toThrow('backup_schema_invalid')
})

it('restores a backup into a clean data directory without losing box, item, or chat photos', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'gde-backup-restore-'))
  directories.push(directory)
  const sourceDirectory = join(directory, 'source')
  const sourcePath = join(sourceDirectory, 'inventory.sqlite')
  await mkdir(sourceDirectory)
  const db = openDatabase(sourcePath)
  const store = createStore(db)
  const place = store.createPlace({ name: 'Инструменты', location: 'полка', hint: null })
  const item = store.addItems(place.id, [{ name: 'Приёмник', details: 'P6F V5' }])![0]!
  const sourcePhotos = createPhotoStorage(join(sourceDirectory, 'photos'))
  const image = new Uint8Array([0xff, 0xd8, 0xff, 7])
  const boxFile = await sourcePhotos.save(image, 'image/jpeg')
  const boxPhotoId = store.addPhoto(place.id, boxFile)!
  const itemFile = await sourcePhotos.save(image, 'image/jpeg')
  db.prepare('INSERT INTO item_photos (item_id, file_name) VALUES (?, ?)').run(item.id, itemFile)
  const conversation = createAssistantRepository(db, { now: () => '2026-12-20T09:00:00.000Z' }).createConversation()
  const searches = createPhotoSearchRepository(db)
  const search = searches.create({ id: 'restore-search', clientRequestId: 'restore-request', digest: 'digest', expiresAt: Date.now() + 60_000 })
  const sourceChatPhotos = createPhotoStorage(join(sourceDirectory, 'photo-search-files'))
  const chatPhoto = (await searches.savePhotos(search.id, sourceChatPhotos, [{ bytes: image, mediaType: 'image/jpeg' }]))[0]!
  expect(searches.continueSearch(search.id, Date.now(), () => conversation.id)).toMatchObject({ kind: 'created', conversationId: conversation.id })
  db.close()

  const backup = await createDatabaseBackup(sourcePath, join(directory, 'backups'))
  const restoredDirectory = join(directory, 'restored')
  await mkdir(restoredDirectory)
  await cp(backup.path, join(restoredDirectory, 'inventory.sqlite'))
  await cp(backup.conversationPhotosPath, join(restoredDirectory, 'photo-search-files'), { recursive: true })
  await cp(join(sourceDirectory, 'photos'), join(restoredDirectory, 'photos'), { recursive: true })

  const restoredDb = openDatabase(join(restoredDirectory, 'inventory.sqlite'))
  try {
    const restoredPhotos = createPhotoStorage(join(restoredDirectory, 'photos'))
    const restoredChatPhotos = createPhotoStorage(join(restoredDirectory, 'photo-search-files'))
    const restoredStore = createStore(restoredDb)
    await createPermanentPhotoCleanup(restoredDb, restoredPhotos).run(true)
    await createPhotoSearchCleanup(createPhotoSearchRepository(restoredDb), restoredChatPhotos).run()

    const restoredBox = await restoredPhotos.read(restoredStore.getPhotoFile(boxPhotoId)!)
    const restoredItemFile = restoredStore.getItemPhotoFile(item.id, Number((restoredDb.prepare('SELECT id FROM item_photos WHERE item_id=?').get(item.id) as { id: number }).id))!
    const restoredItem = await restoredPhotos.read(restoredItemFile)
    const restoredChatFile = createAssistantRepository(restoredDb, { now: () => '2026-12-20T09:00:00.000Z' }).getConversationPhotoFileName(conversation.id, chatPhoto.id)!
    const restoredChat = await restoredChatPhotos.read(restoredChatFile)
    expect([restoredBox.data, restoredItem.data, restoredChat.data].map((data) => Array.from(data))).toEqual([
      Array.from(image), Array.from(image), Array.from(image),
    ])
  } finally { restoredDb.close() }
})

it('rejects a v10 backup without the required assistant_turns table', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'gde-backup-missing-turns-'))
  directories.push(directory)
  const source = join(directory, 'inventory.sqlite')
  const db = openDatabase(source)
  try {
    db.exec('DROP TABLE assistant_turns')
  } finally { db.close() }
  expect(() => verifyDatabaseBackup(source)).toThrow('backup_schema_invalid')
})
