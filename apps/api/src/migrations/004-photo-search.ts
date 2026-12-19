import type Database from 'better-sqlite3'

export function migratePhotoSearchSchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE photo_searches (
      id TEXT PRIMARY KEY,
      client_request_id TEXT NOT NULL UNIQUE,
      digest TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      description TEXT,
      selection TEXT
    );
    CREATE INDEX photo_searches_expiry_idx ON photo_searches(expires_at);

    CREATE TABLE photo_search_files (
      id TEXT PRIMARY KEY,
      file_name TEXT NOT NULL UNIQUE
    );

    CREATE TABLE photo_search_attachments (
      search_id TEXT NOT NULL REFERENCES photo_searches(id) ON DELETE CASCADE,
      photo_id TEXT NOT NULL REFERENCES photo_search_files(id),
      position INTEGER NOT NULL,
      PRIMARY KEY (search_id, position),
      UNIQUE (search_id, photo_id)
    );
    CREATE INDEX photo_search_attachments_file_idx ON photo_search_attachments(photo_id);
  `)
}
