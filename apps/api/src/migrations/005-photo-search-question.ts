import type Database from 'better-sqlite3'

export function migratePhotoSearchQuestionSchema(db: Database.Database): void {
  db.exec(`ALTER TABLE photo_searches ADD COLUMN question TEXT; ALTER TABLE photo_searches ADD COLUMN answer TEXT;`)
}
