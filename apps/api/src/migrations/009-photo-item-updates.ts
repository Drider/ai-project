import type Database from 'better-sqlite3'

export function migratePhotoItemUpdatesSchema(db: Database.Database): void {
  db.exec(`
    ALTER TABLE photo_item_actions ADD COLUMN item_id INTEGER REFERENCES items(id) ON DELETE SET NULL;
    ALTER TABLE photo_item_actions ADD COLUMN item_revision INTEGER;
    ALTER TABLE item_photos ADD COLUMN source_search_id TEXT;
    ALTER TABLE item_photos ADD COLUMN source_photo_id TEXT;
    ALTER TABLE item_photos ADD COLUMN content_sha256 TEXT;
    CREATE UNIQUE INDEX item_photos_source_unique_idx
      ON item_photos(item_id, source_search_id, source_photo_id)
      WHERE source_search_id IS NOT NULL AND source_photo_id IS NOT NULL;
    CREATE UNIQUE INDEX item_photos_content_unique_idx
      ON item_photos(item_id, content_sha256)
      WHERE content_sha256 IS NOT NULL;
  `)
}
