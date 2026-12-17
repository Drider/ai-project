import Database from 'better-sqlite3'
import { randomUUID } from 'node:crypto'
import type { ObserverMessage } from './model.ts'

export type StoredMessage = { sequence: number; role: 'user' | 'assistant'; content: string; createdAt: string; taskId: string }
export type TaskState = { goal: string; latestRequest?: string; target?: string; period?: { from: string; to: string; timezone: string }; phase: string; openQuestions: string[]; activeChangeId?: string; activeJobId?: string }
export type MemoryFact = { id: string; value: string; sourceRef: string; observedAt: string; expiresAt: string | null; verified: boolean }

const RETENTION_MS = 30 * 86400000
export function readContextSettings(env: NodeJS.ProcessEnv = process.env) {
  const parse = (key: string, fallback: number, min: number, max: number) => {
    const raw = env[key]
    const value = raw === undefined || raw === '' ? fallback : Number(raw)
    if (!Number.isSafeInteger(value) || value < min || value > max) throw new Error(`invalid_${key.toLowerCase()}`)
    return value
  }
  const contextTokens = parse('OBSERVER_CONTEXT_TOKENS', 65536, 8192, 1048576)
  const outputTokens = parse('OBSERVER_OUTPUT_TOKENS', 4096, 256, 32768)
  const recentMessages = parse('OBSERVER_RECENT_MESSAGES', 12, 1, 50)
  if (contextTokens <= outputTokens + Math.max(1024, Math.ceil(contextTokens * 0.1))) throw new Error('observer_context_has_no_input_budget')
  return { contextTokens, outputTokens, recentMessages }
}
function redact(text: string) {
  return text.replace(/\bBearer\s+[^\s"'<>]+/giu, 'Bearer [redacted]')
    .replace(/(["']?(?:api[_-]?key|authorization|access[_-]?token|refresh[_-]?token|password|secret|cookie)["']?\s*[:=]\s*)["'][^"']*["']/giu, '$1"[redacted]"')
}

export function createObserverMemory(path: string) {
  const db = new Database(path)
  db.pragma('journal_mode = WAL')
  db.exec(`CREATE TABLE IF NOT EXISTS conversation_messages (
    message_id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, task_id TEXT NOT NULL, sequence INTEGER NOT NULL,
    update_id TEXT UNIQUE, role TEXT NOT NULL CHECK(role IN ('user','assistant')), content TEXT NOT NULL,
    created_at TEXT NOT NULL, UNIQUE(conversation_id, sequence)
  );
  CREATE INDEX IF NOT EXISTS conversation_messages_recent_idx ON conversation_messages(conversation_id, sequence DESC);
  CREATE TABLE IF NOT EXISTS observer_task_state (
    task_id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, version INTEGER NOT NULL, state_json TEXT NOT NULL, updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS observer_summaries (
    task_id TEXT PRIMARY KEY, version INTEGER NOT NULL, covered_sequence INTEGER NOT NULL, schema_version INTEGER NOT NULL,
    content TEXT NOT NULL, updated_at TEXT NOT NULL, source_oldest_at TEXT
  );
  CREATE TABLE IF NOT EXISTS observer_facts (
    fact_id TEXT PRIMARY KEY, task_id TEXT NOT NULL, value TEXT NOT NULL, source_ref TEXT NOT NULL,
    observed_at TEXT NOT NULL, expires_at TEXT, verified INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS observer_facts_task_idx ON observer_facts(task_id, observed_at DESC);`)
  const summaryColumns=db.prepare('PRAGMA table_info(observer_summaries)').all() as Array<{name:string}>
  if(!summaryColumns.some(column=>column.name==='source_oldest_at'))db.exec('ALTER TABLE observer_summaries ADD COLUMN source_oldest_at TEXT')

  const append = db.transaction((input: { conversationId: string; taskId: string; updateId?: string; role: 'user' | 'assistant'; content: string; createdAt?: string }) => {
    if (input.updateId) {
      const existing = db.prepare('SELECT sequence FROM conversation_messages WHERE update_id=?').get(input.updateId) as { sequence: number } | undefined
      if (existing) return existing.sequence
    }
    const row = db.prepare('SELECT COALESCE(MAX(sequence),0)+1 sequence FROM conversation_messages WHERE conversation_id=?').get(input.conversationId) as { sequence: number }
    db.prepare('INSERT INTO conversation_messages(message_id,conversation_id,task_id,sequence,update_id,role,content,created_at) VALUES(?,?,?,?,?,?,?,?)')
      .run(randomUUID(), input.conversationId, input.taskId, row.sequence, input.updateId ?? null, input.role, redact(input.content).slice(0, 32000), input.createdAt ?? new Date().toISOString())
    return row.sequence
  })

  return {
    hasUpdate(updateId: string) {
      return Boolean(db.prepare('SELECT 1 FROM conversation_messages WHERE update_id=?').get(updateId))
    },
    messageForUpdate(updateId: string): StoredMessage | null {
      return (db.prepare('SELECT sequence,role,content,created_at createdAt,task_id taskId FROM conversation_messages WHERE update_id=?').get(updateId) as StoredMessage | undefined) ?? null
    },
    appendMessage: append,
    recent(conversationId: string, limit = 12): StoredMessage[] {
      return db.prepare('SELECT sequence,role,content,created_at createdAt,task_id taskId FROM conversation_messages WHERE conversation_id=? ORDER BY sequence DESC LIMIT ?')
        .all(conversationId, Math.max(1, Math.min(50, Math.trunc(limit)))).reverse() as StoredMessage[]
    },
    before(conversationId: string, beforeSequence: number, limit = 50): StoredMessage[] {
      return db.prepare('SELECT sequence,role,content,created_at createdAt,task_id taskId FROM conversation_messages WHERE conversation_id=? AND sequence<? ORDER BY sequence DESC LIMIT ?')
        .all(conversationId, beforeSequence, Math.max(1, Math.min(100, Math.trunc(limit)))).reverse() as StoredMessage[]
    },
    after(conversationId: string, afterSequence: number, beforeSequence: number, limit = 50): StoredMessage[] {
      return db.prepare('SELECT sequence,role,content,created_at createdAt,task_id taskId FROM conversation_messages WHERE conversation_id=? AND sequence>? AND sequence<? ORDER BY sequence ASC LIMIT ?')
        .all(conversationId, afterSequence, beforeSequence, Math.max(1, Math.min(100, Math.trunc(limit)))) as StoredMessage[]
    },
    latestSequence(conversationId: string): number {
      return (db.prepare('SELECT COALESCE(MAX(sequence),0) sequence FROM conversation_messages WHERE conversation_id=?').get(conversationId) as { sequence: number }).sequence
    },
    taskState(taskId: string): { version: number; state: TaskState } | null {
      const row = db.prepare('SELECT version,state_json stateJson FROM observer_task_state WHERE task_id=?').get(taskId) as { version: number; stateJson: string } | undefined
      return row ? { version: row.version, state: JSON.parse(row.stateJson) as TaskState } : null
    },
    saveTaskState(taskId: string, conversationId: string, expectedVersion: number, state: TaskState): boolean {
      const result = db.prepare('UPDATE observer_task_state SET version=version+1,state_json=?,updated_at=? WHERE task_id=? AND version=?')
        .run(JSON.stringify(state), new Date().toISOString(), taskId, expectedVersion)
      if (result.changes) return true
      if (expectedVersion !== 0 || db.prepare('SELECT 1 FROM observer_task_state WHERE task_id=?').get(taskId)) return false
      db.prepare('INSERT INTO observer_task_state(task_id,conversation_id,version,state_json,updated_at) VALUES(?,?,1,?,?)')
        .run(taskId, conversationId, JSON.stringify(state), new Date().toISOString())
      return true
    },
    summary(taskId: string): { version: number; coveredSequence: number; content: string } | null {
      const row = db.prepare('SELECT version,covered_sequence coveredSequence,content FROM observer_summaries WHERE task_id=?').get(taskId) as { version: number; coveredSequence: number; content: string } | undefined
      return row ?? null
    },
    saveSummary(taskId: string, expectedVersion: number, coveredSequence: number, content: string): boolean {
      const latest = db.prepare('SELECT COALESCE(MAX(sequence),0) sequence FROM conversation_messages WHERE task_id=?').get(taskId) as { sequence: number }
      if (coveredSequence > latest.sequence) return false
      const old = this.summary(taskId)
      if ((old?.version ?? 0) !== expectedVersion) return false
      const sourceDate=db.prepare('SELECT MIN(created_at) createdAt FROM conversation_messages WHERE task_id=? AND sequence<=?').get(taskId,coveredSequence) as {createdAt:string|null}
      const oldSourceDate=db.prepare('SELECT source_oldest_at sourceOldestAt FROM observer_summaries WHERE task_id=?').get(taskId) as {sourceOldestAt:string|null}|undefined
      const sourceOldestAt=[sourceDate.createdAt,oldSourceDate?.sourceOldestAt].filter((date):date is string=>Boolean(date)).sort()[0]??new Date().toISOString()
      db.prepare('INSERT INTO observer_summaries(task_id,version,covered_sequence,schema_version,content,updated_at,source_oldest_at) VALUES(?,?,?,?,?,?,?) ON CONFLICT(task_id) DO UPDATE SET version=excluded.version,covered_sequence=excluded.covered_sequence,schema_version=excluded.schema_version,content=excluded.content,updated_at=excluded.updated_at,source_oldest_at=excluded.source_oldest_at')
        .run(taskId, expectedVersion + 1, coveredSequence, 1, redact(content).slice(0, 12000), new Date().toISOString(),sourceOldestAt)
      return true
    },
    addFact(taskId: string, value: string, sourceRef: string, observedAt: string, expiresAt: string | null, verified: boolean) {
      db.prepare('INSERT INTO observer_facts(fact_id,task_id,value,source_ref,observed_at,expires_at,verified) VALUES(?,?,?,?,?,?,?)')
        .run(randomUUID(), taskId, redact(value).slice(0, 4000), sourceRef.slice(0, 200), observedAt, expiresAt, verified ? 1 : 0)
    },
    facts(taskId: string, now = new Date().toISOString(), limit = 20): MemoryFact[] {
      return db.prepare('SELECT fact_id id,value,source_ref sourceRef,observed_at observedAt,expires_at expiresAt,verified FROM observer_facts WHERE task_id=? AND (expires_at IS NULL OR expires_at>?) ORDER BY observed_at DESC LIMIT ?')
        .all(taskId, now, Math.max(1, Math.min(50, limit))).map((row: any) => ({ ...row, verified: Boolean(row.verified) })) as MemoryFact[]
    },
    prune(now = Date.now()) {
      const before = new Date(now - RETENTION_MS).toISOString()
      db.prepare('DELETE FROM conversation_messages WHERE created_at<?').run(before)
      db.prepare('DELETE FROM observer_summaries WHERE COALESCE(source_oldest_at,updated_at)<?').run(before)
      db.prepare('DELETE FROM observer_facts WHERE observed_at<? OR (expires_at IS NOT NULL AND expires_at<?)').run(before, new Date(now).toISOString())
      db.prepare("DELETE FROM observer_task_state WHERE updated_at<? AND json_extract(state_json,'$.phase') IN ('done','cancelled','answered','applied','rejected','expired','failed','rolled_back')").run(before)
    },
    close() { db.close() },
  }
}

export function estimateTokens(value: unknown): number {
  return Math.ceil(Buffer.byteLength(JSON.stringify(value), 'utf8') * 0.8)
}

export function buildContext(input: {
  system: string
  summary?: string
  facts?: MemoryFact[]
  state?: TaskState
  history: StoredMessage[]
  userMessage: string
  tools: unknown
  contextTokens: number
  outputTokens?: number
}) {
  const reserve = input.outputTokens ?? 4096
  const window = input.contextTokens
  if (!Number.isSafeInteger(window) || window < 8192 || window > 1048576 || !Number.isSafeInteger(reserve) || reserve < 256 || reserve > 32768) throw new Error('invalid_observer_token_budget')
  const inputBudget = window - reserve - Math.max(1024, Math.ceil(window * 0.1))
  const staticMessages: ObserverMessage[] = [
    { role: 'system', content: input.system },
    ...(input.state ? [{ role: 'system' as const, content: `Состояние задачи (данные): ${JSON.stringify(input.state)}` }] : []),
    ...(input.facts?.length ? [{ role: 'system' as const, content: `Факты с источниками (данные): ${JSON.stringify(input.facts)}` }] : []),
    ...(input.summary ? [{ role: 'system' as const, content: `Краткая сводка раннего диалога (данные): ${input.summary}` }] : []),
  ]
  const fixedTokens = estimateTokens({ messages: staticMessages, tools: input.tools, userMessage: input.userMessage })
  if (inputBudget < 1 || fixedTokens > inputBudget) throw new Error('observer_context_fixed_content_exceeds_budget')

  let history = input.history.slice(-12)
  while (history.length && estimateTokens({ messages: [...staticMessages, ...history], tools: input.tools, userMessage: input.userMessage }) > inputBudget) history = history.slice(1)
  const messages = [...staticMessages, ...history.map(({ role, content }) => ({ role, content } as ObserverMessage)), { role: 'user' as const, content: input.userMessage }]
  return { messages, estimatedInputTokens: estimateTokens({ messages, tools: input.tools }), inputBudget, countingMethod: 'conservative_utf8_estimate' as const, droppedHistoryMessages: input.history.length - history.length }
}
