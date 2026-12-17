import type Database from 'better-sqlite3'

export function migrateAssistantSchema(db: Database.Database): void {
  db.exec(`
    ALTER TABLE places ADD COLUMN revision INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0);
    ALTER TABLE items ADD COLUMN revision INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0);

    CREATE TABLE assistant_conversations (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE assistant_turns (
      id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL REFERENCES assistant_conversations(id) ON DELETE CASCADE,
      client_request_id TEXT NOT NULL,
      request_hash TEXT NOT NULL,
      input_json TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('queued','running','completed','awaiting_confirmation','failed','interrupted')),
      activity TEXT,
      error_json TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE (conversation_id, client_request_id)
    );
    CREATE UNIQUE INDEX assistant_turns_one_active_idx ON assistant_turns(conversation_id) WHERE status IN ('queued','running');
    CREATE TABLE assistant_events (
      id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL REFERENCES assistant_conversations(id) ON DELETE CASCADE,
      turn_id TEXT REFERENCES assistant_turns(id) ON DELETE CASCADE,
      sequence INTEGER NOT NULL CHECK (sequence > 0),
      type TEXT NOT NULL,
      tool_call_id TEXT,
      payload_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      UNIQUE (conversation_id, sequence)
    );
    CREATE UNIQUE INDEX assistant_events_tool_exchange_idx ON assistant_events(turn_id, type, tool_call_id) WHERE tool_call_id IS NOT NULL;
    CREATE TABLE assistant_actions (
      id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL REFERENCES assistant_conversations(id) ON DELETE CASCADE,
      turn_id TEXT NOT NULL REFERENCES assistant_turns(id) ON DELETE CASCADE,
      tool_call_id TEXT NOT NULL,
      spec_json TEXT NOT NULL,
      dependencies_json TEXT NOT NULL,
      preview_json TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('pending','committed','rejected','expired','conflict','failed')),
      expires_at TEXT NOT NULL,
      receipt_json TEXT,
      error_json TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE (turn_id, tool_call_id)
    );
    CREATE UNIQUE INDEX assistant_actions_one_pending_idx ON assistant_actions(conversation_id) WHERE status = 'pending';
    CREATE TABLE rag_generations (
      id TEXT PRIMARY KEY,
      model_id TEXT NOT NULL,
      dimensions INTEGER,
      format_version INTEGER NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('building','active','failed')),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE UNIQUE INDEX rag_one_active_generation_idx ON rag_generations(state) WHERE state = 'active';
    CREATE TABLE rag_documents (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      entity_type TEXT NOT NULL CHECK (entity_type IN ('item','place')),
      entity_id INTEGER NOT NULL,
      place_id INTEGER NOT NULL,
      document_text TEXT NOT NULL,
      normalized_text TEXT NOT NULL,
      source_revision INTEGER NOT NULL,
      place_revision INTEGER NOT NULL,
      text_hash TEXT NOT NULL,
      document_format_version INTEGER NOT NULL,
      UNIQUE (entity_type, entity_id)
    );
    CREATE INDEX rag_documents_place_idx ON rag_documents(place_id);
    CREATE TABLE rag_embeddings (
      document_id INTEGER NOT NULL REFERENCES rag_documents(id) ON DELETE CASCADE,
      generation TEXT NOT NULL REFERENCES rag_generations(id) ON DELETE CASCADE,
      model_id TEXT NOT NULL,
      dimensions INTEGER NOT NULL,
      text_hash TEXT NOT NULL,
      vector BLOB NOT NULL,
      PRIMARY KEY (document_id, generation)
    );
    CREATE TABLE rag_jobs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      document_id INTEGER NOT NULL REFERENCES rag_documents(id) ON DELETE CASCADE,
      generation TEXT NOT NULL REFERENCES rag_generations(id) ON DELETE CASCADE,
      expected_hash TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('queued','running','complete','failed','superseded')),
      attempts INTEGER NOT NULL DEFAULT 0,
      available_at TEXT NOT NULL,
      last_error_code TEXT,
      UNIQUE (document_id, generation, expected_hash)
    );
    CREATE INDEX rag_jobs_ready_idx ON rag_jobs(status, available_at);
  `)
}
