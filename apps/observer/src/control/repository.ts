import Database from 'better-sqlite3'
import { createHash, randomUUID } from 'node:crypto'

export type ChangeKind = 'setting' | 'monitoring_config' | 'deploy' | 'rollback'
export type ChangeState = 'validated' | 'awaiting_confirmation' | 'queued' | 'running' | 'succeeded' | 'rolled_back' | 'failed' | 'rejected' | 'expired' | 'cancelled'
export type ControlChange = {
  id: string
  kind: ChangeKind
  baseRevision: string
  payload: unknown
  artifactHash: string
  diff: string
  checks: string[]
  consequences: string
  state: ChangeState
  ownerId: string
  chatId: string
  taskId: string | null
  executorId: string | null
  createdAt: string
  expiresAt: string
  updatedAt: string
  result: unknown
}

const changeKinds = new Set<ChangeKind>(['setting', 'monitoring_config', 'deploy', 'rollback'])
const states = new Set<ChangeState>(['validated', 'awaiting_confirmation', 'queued', 'running', 'succeeded', 'rolled_back', 'failed', 'rejected', 'expired', 'cancelled'])

function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`).join(',')}}`
}

export function hashArtifact(value: unknown): string {
  return createHash('sha256').update(canonical(value)).digest('hex')
}

export function openControlRepository(path: string) {
  const db = new Database(path)
  db.pragma('journal_mode = WAL')
  db.exec(`CREATE TABLE IF NOT EXISTS control_changes (
    id TEXT PRIMARY KEY, kind TEXT NOT NULL, base_revision TEXT NOT NULL,
    payload_json TEXT NOT NULL, artifact_hash TEXT NOT NULL, diff TEXT NOT NULL,
    checks_json TEXT NOT NULL, consequences TEXT NOT NULL, state TEXT NOT NULL,
    owner_id TEXT NOT NULL, chat_id TEXT NOT NULL, task_id TEXT,
    created_at TEXT NOT NULL, expires_at TEXT NOT NULL, updated_at TEXT NOT NULL, executor_id TEXT, notified_at TEXT,
    result_json TEXT
  );
  CREATE INDEX IF NOT EXISTS control_changes_state_idx ON control_changes(state, expires_at);
  CREATE INDEX IF NOT EXISTS control_changes_task_idx ON control_changes(task_id, created_at);`)

  const columns=db.prepare('PRAGMA table_info(control_changes)').all() as Array<{name:string}>
  if(!columns.some((column)=>column.name==='executor_id'))db.exec('ALTER TABLE control_changes ADD COLUMN executor_id TEXT')
  if(!columns.some((column)=>column.name==='notified_at'))db.exec('ALTER TABLE control_changes ADD COLUMN notified_at TEXT')

  const selectChange = db.prepare(`SELECT id,kind,base_revision baseRevision,payload_json payloadJson,artifact_hash artifactHash,diff,
    checks_json checksJson,consequences,state,owner_id ownerId,chat_id chatId,task_id taskId,executor_id executorId,created_at createdAt,
    expires_at expiresAt,updated_at updatedAt,result_json resultJson FROM control_changes WHERE id=?`)

  function parse(row: Record<string, unknown> | undefined): ControlChange | null {
    if (!row) return null
    if (!changeKinds.has(row.kind as ChangeKind) || !states.has(row.state as ChangeState)) throw new Error('control_repository_corrupt')
    return {
      id: String(row.id), kind: row.kind as ChangeKind, baseRevision: String(row.baseRevision),
      payload: JSON.parse(String(row.payloadJson)), artifactHash: String(row.artifactHash), diff: String(row.diff),
      checks: JSON.parse(String(row.checksJson)) as string[], consequences: String(row.consequences), state: row.state as ChangeState,
      ownerId: String(row.ownerId), chatId: String(row.chatId), taskId: row.taskId === null ? null : String(row.taskId), executorId: row.executorId === null ? null : String(row.executorId),
      createdAt: String(row.createdAt), expiresAt: String(row.expiresAt), updatedAt: String(row.updatedAt),
      result: row.resultJson === null ? null : JSON.parse(String(row.resultJson)),
    }
  }

  const create = db.transaction((input: {
    kind: ChangeKind; baseRevision: string; payload: unknown; diff: string; checks: string[]; consequences: string
    ownerId: string; chatId: string; taskId?: string; now?: Date; ttlMs?: number
  }) => {
    if (!changeKinds.has(input.kind) || !input.baseRevision || input.baseRevision.length > 200 || input.diff.length > 20000 || input.consequences.length > 2000) throw new Error('invalid_change')
    if (!Number.isSafeInteger(Number(input.ownerId)) || !Number.isSafeInteger(Number(input.chatId))) throw new Error('invalid_change_owner')
    const now = input.now ?? new Date()
    const ttlMs = input.ttlMs ?? 15 * 60 * 1000
    if (!Number.isSafeInteger(ttlMs) || ttlMs < 1000 || ttlMs > 15 * 60 * 1000) throw new Error('invalid_change_expiry')
    const id = randomUUID()
    db.prepare(`UPDATE control_changes SET state='cancelled',updated_at=? WHERE state='awaiting_confirmation' AND owner_id=? AND chat_id=?`).run(now.toISOString(),input.ownerId,input.chatId)
    const payload = JSON.parse(JSON.stringify(input.payload)) as unknown
    const artifactHash = hashArtifact({ kind: input.kind, baseRevision: input.baseRevision, payload })
    const createdAt = now.toISOString()
    const expiresAt = new Date(now.getTime() + ttlMs).toISOString()
    db.prepare(`INSERT INTO control_changes(id,kind,base_revision,payload_json,artifact_hash,diff,checks_json,consequences,state,owner_id,chat_id,task_id,created_at,expires_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(id,input.kind,input.baseRevision,canonical(payload),artifactHash,input.diff,JSON.stringify(input.checks),input.consequences,'awaiting_confirmation',input.ownerId,input.chatId,input.taskId??null,createdAt,expiresAt,createdAt)
    return parse(selectChange.get(id) as Record<string, unknown>)!
  })

  const updateState = db.prepare(`UPDATE control_changes SET state=?,updated_at=?,result_json=? WHERE id=? AND state=?`)

  const allowedTransitions: Record<ChangeState, ChangeState[]> = {
    validated: ['awaiting_confirmation','cancelled','failed'],
    awaiting_confirmation: ['queued','rejected','expired','cancelled'],
    queued: ['running','cancelled','failed'],
    running: ['succeeded','rolled_back','failed'],
    succeeded: [], rolled_back: [], failed: [], rejected: [], expired: [], cancelled: [],
  }

  return {
    create,
    get(id: string) { return parse(selectChange.get(id) as Record<string, unknown> | undefined) },
    runnable() {
      const rows=db.prepare(`SELECT id,kind,base_revision baseRevision,payload_json payloadJson,artifact_hash artifactHash,diff,checks_json checksJson,consequences,state,owner_id ownerId,chat_id chatId,task_id taskId,executor_id executorId,created_at createdAt,expires_at expiresAt,updated_at updatedAt,result_json resultJson FROM control_changes WHERE kind!='setting' AND state IN ('queued','running') ORDER BY created_at,id LIMIT 20`).all() as Record<string,unknown>[]
      return rows.map(parse).filter((change):change is ControlChange=>change!==null)
    },
    unnotifiedCompleted() {
      const rows=db.prepare(`SELECT id,kind,base_revision baseRevision,payload_json payloadJson,artifact_hash artifactHash,diff,checks_json checksJson,consequences,state,owner_id ownerId,chat_id chatId,task_id taskId,executor_id executorId,created_at createdAt,expires_at expiresAt,updated_at updatedAt,result_json resultJson FROM control_changes WHERE kind!='setting' AND state IN ('succeeded','rolled_back','failed') AND notified_at IS NULL ORDER BY updated_at LIMIT 20`).all() as Record<string,unknown>[]
      return rows.map(parse).filter((change):change is ControlChange=>change!==null)
    },
    markNotified(id:string,now=new Date()) {return db.prepare(`UPDATE control_changes SET notified_at=?,updated_at=? WHERE id=? AND notified_at IS NULL AND state IN ('succeeded','rolled_back','failed')`).run(now.toISOString(),now.toISOString(),id).changes===1},
    claim(id:string,executorId:string,now=new Date()) {
      if(!/^[A-Za-z0-9._-]{1,80}$/u.test(executorId))throw new Error('invalid_executor_id')
      const change=parse(selectChange.get(id) as Record<string,unknown>|undefined)
      if(!change||change.kind==='setting')throw new Error('change_not_runnable')
      if(change.state==='running'&&change.executorId===executorId)return change
      if(change.state!=='queued')throw new Error('change_not_runnable')
      const result=db.prepare(`UPDATE control_changes SET state='running',executor_id=?,updated_at=? WHERE id=? AND state='queued' AND kind!='setting'`).run(executorId,now.toISOString(),id)
      if(result.changes!==1)throw new Error('change_state_conflict')
      return parse(selectChange.get(id) as Record<string,unknown>)!
    },
    complete(input:{id:string;executorId:string;state:'succeeded'|'rolled_back'|'failed';result:unknown;now?:Date}) {
      const change=parse(selectChange.get(input.id) as Record<string,unknown>|undefined)
      if(!change||change.executorId!==input.executorId||change.kind==='setting')throw new Error('change_forbidden')
      if(change.state===input.state)return change
      if(change.state!=='running')throw new Error('change_state_conflict')
      return this.transition({id:input.id,from:'running',to:input.state,result:input.result,now:input.now})
    },
    pendingForOwner(ownerId: string, chatId: string, now = new Date()) {
      const currentTime = now.toISOString()
      db.prepare(`UPDATE control_changes SET state='expired',updated_at=? WHERE state='awaiting_confirmation' AND expires_at<=?`).run(currentTime,currentTime)
      const row = db.prepare(`SELECT id,kind,base_revision baseRevision,payload_json payloadJson,artifact_hash artifactHash,diff,checks_json checksJson,consequences,state,owner_id ownerId,chat_id chatId,task_id taskId,executor_id executorId,created_at createdAt,expires_at expiresAt,updated_at updatedAt,result_json resultJson FROM control_changes WHERE state='awaiting_confirmation' AND owner_id=? AND chat_id=? ORDER BY created_at DESC LIMIT 1`).get(ownerId,chatId) as Record<string, unknown> | undefined
      return parse(row)
    },
    confirm(input: { id: string; ownerId: string; chatId: string; baseRevision: string; now?: Date }) {
      const now = input.now ?? new Date()
      const change = parse(selectChange.get(input.id) as Record<string, unknown> | undefined)
      if (!change || change.state !== 'awaiting_confirmation') throw new Error('change_not_pending')
      if (change.ownerId !== input.ownerId || change.chatId !== input.chatId) throw new Error('change_forbidden')
      if (Date.parse(change.expiresAt) <= now.getTime()) {
        updateState.run('expired',now.toISOString(),null,change.id,'awaiting_confirmation')
        throw new Error('change_expired')
      }
      if (change.baseRevision !== input.baseRevision) throw new Error('change_revision_conflict')
      if (hashArtifact({ kind: change.kind, baseRevision: change.baseRevision, payload: change.payload }) !== change.artifactHash) throw new Error('change_artifact_tampered')
      const result = updateState.run('queued',now.toISOString(),null,change.id,'awaiting_confirmation')
      if (result.changes !== 1) throw new Error('change_not_pending')
      return parse(selectChange.get(change.id) as Record<string, unknown>)!
    },
    transition(input: { id: string; from: ChangeState; to: ChangeState; result?: unknown; now?: Date }) {
      if (!states.has(input.from) || !allowedTransitions[input.from].includes(input.to)) throw new Error('invalid_change_state')
      const result = updateState.run(input.to,(input.now??new Date()).toISOString(),input.result === undefined ? null : JSON.stringify(input.result),input.id,input.from)
      if (result.changes !== 1) throw new Error('change_state_conflict')
      return parse(selectChange.get(input.id) as Record<string, unknown>)!
    },
    close() { db.close() },
  }
}
