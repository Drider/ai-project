import type Database from 'better-sqlite3'

export function migrateItemPhotosSchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE item_photos (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      item_id INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
      file_name TEXT NOT NULL UNIQUE,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    );
    CREATE INDEX item_photos_item_id_idx ON item_photos(item_id, id);

    CREATE TABLE photo_item_actions (
      id TEXT PRIMARY KEY,
      client_request_id TEXT NOT NULL UNIQUE,
      request_digest TEXT NOT NULL,
      search_id TEXT NOT NULL,
      conversation_id TEXT REFERENCES assistant_conversations(id) ON DELETE SET NULL,
      candidate_id TEXT NOT NULL,
      place_id INTEGER NOT NULL,
      place_revision INTEGER NOT NULL,
      name TEXT NOT NULL,
      details TEXT,
      photo_ids_json TEXT NOT NULL,
      preview_json TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('pending','committed','rejected','expired','conflict','failed')),
      expires_at TEXT NOT NULL,
      receipt_json TEXT,
      error_json TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX photo_item_actions_conversation_pending_idx ON photo_item_actions(conversation_id, created_at) WHERE status = 'pending';
  `)
}
