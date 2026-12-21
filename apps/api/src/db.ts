import Database from 'better-sqlite3'
import { migrateAssistantSchema } from './migrations/002-assistant.ts'
import { migrateAiControlsSchema } from './migrations/003-ai-controls.ts'

import { migratePhotoSearchSchema } from './migrations/004-photo-search.ts'
import { migratePhotoSearchQuestionSchema } from './migrations/005-photo-search-question.ts'
import { migrateConversationPhotosSchema } from './migrations/006-conversation-photos.ts'
import { migrateItemPhotosSchema } from './migrations/007-item-photos.ts'
import { migratePhotoFileDeletionsSchema } from './migrations/008-photo-file-deletions.ts'
import { migratePhotoItemUpdatesSchema } from './migrations/009-photo-item-updates.ts'
import { migrateAppearanceSchema } from './migrations/010-appearance.ts'

const CURRENT_SCHEMA_VERSION = 10

export function openDatabase(path: string): Database.Database {
  const db = new Database(path)
  db.pragma('foreign_keys = ON')
  db.pragma('journal_mode = WAL')

  const currentVersion = db.pragma('user_version', { simple: true }) as number
  if (currentVersion > CURRENT_SCHEMA_VERSION) {
    db.close()
    throw new Error('Версия базы данных новее поддерживаемой.')
  }

  const migrate = db.transaction(() => {
    if (currentVersion < 1) {
      db.exec(`
        CREATE TABLE places (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          name TEXT NOT NULL,
          location TEXT NOT NULL,
          hint TEXT,
          created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
          updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
        );

        CREATE TABLE photos (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          place_id INTEGER NOT NULL REFERENCES places(id) ON DELETE CASCADE,
          file_name TEXT NOT NULL UNIQUE,
          created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
        );

        CREATE TABLE items (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          place_id INTEGER NOT NULL REFERENCES places(id) ON DELETE CASCADE,
          name TEXT NOT NULL,
          details TEXT,
          created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
        );

        CREATE INDEX items_place_id_idx ON items(place_id, id);
        CREATE INDEX photos_place_id_idx ON photos(place_id, id);
      `)
      db.pragma('user_version = 1')
    }
    if (currentVersion < 2) {
      migrateAssistantSchema(db)
      db.pragma('user_version = 2')
    }
    if (currentVersion < 3) {
      migrateAiControlsSchema(db)
      db.pragma('user_version = 3')
    }
    if (currentVersion < 4) {
      migratePhotoSearchSchema(db)
      db.pragma('user_version = 4')
    }
    if (currentVersion < 5) {
      migratePhotoSearchQuestionSchema(db)
      db.pragma('user_version = 5')
    }
    if (currentVersion < 6) {
      migrateConversationPhotosSchema(db)
      db.pragma('user_version = 6')
    }
    if (currentVersion < 7) {
      migrateItemPhotosSchema(db)
      db.pragma('user_version = 7')
    }
    if (currentVersion < 8) {
      migratePhotoFileDeletionsSchema(db)
      db.pragma('user_version = 8')
    }
    if (currentVersion < 9) {
      migratePhotoItemUpdatesSchema(db)
      db.pragma('user_version = 9')
    }
    if (currentVersion < 10) {
      migrateAppearanceSchema(db)
      db.pragma('user_version = 10')
    }
  })
  migrate()

  return db
}
