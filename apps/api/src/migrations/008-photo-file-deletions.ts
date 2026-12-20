import type Database from 'better-sqlite3'

export function migratePhotoFileDeletionsSchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE photo_file_deletions (
      file_name TEXT PRIMARY KEY,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    );
  `)
}
