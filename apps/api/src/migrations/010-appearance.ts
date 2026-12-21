import type Database from 'better-sqlite3'

export function migrateAppearanceSchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS appearance_settings (
      id INTEGER PRIMARY KEY CHECK(id = 1),
      theme TEXT NOT NULL CHECK(theme IN ('classic', 'pipboy'))
    );

    INSERT INTO appearance_settings (id, theme)
    VALUES (1, 'classic')
    ON CONFLICT(id) DO NOTHING;
  `)
}
