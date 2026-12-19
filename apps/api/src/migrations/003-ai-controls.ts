import type Database from 'better-sqlite3'

export function migrateAiControlsSchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE ai_daily_usage (
      day TEXT NOT NULL,
      user_id TEXT NOT NULL,
      requests INTEGER NOT NULL CHECK (requests >= 0),
      PRIMARY KEY (day, user_id)
    );

    CREATE TABLE ai_attempts (
      id TEXT PRIMARY KEY,
      day TEXT NOT NULL,
      model TEXT NOT NULL,
      operation TEXT NOT NULL,
      attempt INTEGER NOT NULL DEFAULT 1,
      amount_micro_rub INTEGER NOT NULL CHECK (amount_micro_rub >= 0),
      cost_quality TEXT NOT NULL CHECK (cost_quality IN ('reserved','estimated','reported')),
      input_tokens INTEGER,
      output_tokens INTEGER,
      outcome TEXT NOT NULL DEFAULT 'pending' CHECK (outcome IN ('pending','success','error')),
      error_code TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX ai_attempts_day_idx ON ai_attempts(day, model, operation);
    CREATE INDEX ai_attempts_created_idx ON ai_attempts(created_at);
  `)
}
