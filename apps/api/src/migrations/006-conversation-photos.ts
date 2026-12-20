import type Database from 'better-sqlite3'

export function migrateConversationPhotosSchema(db: Database.Database): void {
  db.exec(`
    ALTER TABLE photo_searches ADD COLUMN continued_conversation_id TEXT;

    CREATE TABLE assistant_conversation_photos (
      conversation_id TEXT NOT NULL REFERENCES assistant_conversations(id) ON DELETE CASCADE,
      photo_id TEXT NOT NULL REFERENCES photo_search_files(id),
      position INTEGER NOT NULL,
      PRIMARY KEY (conversation_id, position),
      UNIQUE (conversation_id, photo_id)
    );
    CREATE INDEX assistant_conversation_photos_file_idx ON assistant_conversation_photos(photo_id);
  `)
}
