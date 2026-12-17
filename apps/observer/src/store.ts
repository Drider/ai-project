import Database from 'better-sqlite3'

export type EventRecord = {
  eventId: string
  traceId: string
  startedAt: string
  finishedAt: string | null
  source: 'service' | 'observer'
  operation: string
  model: string
  status: string
  durationMs: number | null
  inputTokens: number | null
  outputTokens: number | null
  costRub: number | null
  costQuality: 'reported' | 'estimated' | 'unknown'
  toolName: string | null
  phase?: string | null
  errorCode?: string | null
  diagnosticCode?: string | null
  inputText?: string | null
  outputText?: string | null
  rawRequest?: string | null
  rawResponse?: string | null
  rawError?: string | null
}

export function openTelemetryStore(path: string) {
  const db = new Database(path)
  db.pragma('journal_mode = WAL')
  db.exec(`CREATE TABLE IF NOT EXISTS events (
    event_id TEXT PRIMARY KEY, trace_id TEXT NOT NULL, started_at TEXT NOT NULL,
    finished_at TEXT, source TEXT NOT NULL, operation TEXT NOT NULL, model TEXT NOT NULL,
    status TEXT NOT NULL, duration_ms INTEGER, input_tokens INTEGER, output_tokens INTEGER,
    cost_rub REAL, cost_quality TEXT NOT NULL, tool_name TEXT,
    phase TEXT, error_code TEXT, diagnostic_code TEXT,
    input_text TEXT, output_text TEXT, raw_request TEXT, raw_response TEXT, raw_error TEXT
  );
  CREATE INDEX IF NOT EXISTS events_started_idx ON events(started_at);
  CREATE INDEX IF NOT EXISTS events_trace_idx ON events(trace_id);
  CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS deliveries (delivery_key TEXT PRIMARY KEY, sent_at TEXT NOT NULL);`)
  const columns = db.prepare('PRAGMA table_info(events)').all() as Array<{name:string}>
  if(!columns.some(column=>column.name==='input_text')) db.exec('ALTER TABLE events ADD COLUMN input_text TEXT')
  if(!columns.some(column=>column.name==='output_text')) db.exec('ALTER TABLE events ADD COLUMN output_text TEXT')
  if(!columns.some(column=>column.name==='phase')) db.exec('ALTER TABLE events ADD COLUMN phase TEXT')
  if(!columns.some(column=>column.name==='error_code')) db.exec('ALTER TABLE events ADD COLUMN error_code TEXT')
  if(!columns.some(column=>column.name==='diagnostic_code')) db.exec('ALTER TABLE events ADD COLUMN diagnostic_code TEXT')
  if(!columns.some(column=>column.name==='raw_request')) db.exec('ALTER TABLE events ADD COLUMN raw_request TEXT')
  if(!columns.some(column=>column.name==='raw_response')) db.exec('ALTER TABLE events ADD COLUMN raw_response TEXT')
  if(!columns.some(column=>column.name==='raw_error')) db.exec('ALTER TABLE events ADD COLUMN raw_error TEXT')
  const insert = db.prepare(`INSERT INTO events(event_id,trace_id,started_at,finished_at,source,operation,model,status,duration_ms,input_tokens,output_tokens,cost_rub,cost_quality,tool_name,phase,error_code,diagnostic_code,input_text,output_text,raw_request,raw_response,raw_error)
    VALUES (@eventId,@traceId,@startedAt,@finishedAt,@source,@operation,@model,@status,@durationMs,@inputTokens,@outputTokens,@costRub,@costQuality,@toolName,@phase,@errorCode,@diagnosticCode,@inputText,@outputText,@rawRequest,@rawResponse,@rawError)
    ON CONFLICT(event_id) DO UPDATE SET finished_at=excluded.finished_at,status=excluded.status,duration_ms=excluded.duration_ms,input_tokens=excluded.input_tokens,output_tokens=excluded.output_tokens,cost_rub=excluded.cost_rub,cost_quality=excluded.cost_quality,tool_name=excluded.tool_name,phase=excluded.phase,error_code=excluded.error_code,diagnostic_code=excluded.diagnostic_code,input_text=excluded.input_text,output_text=excluded.output_text,raw_request=excluded.raw_request,raw_response=excluded.raw_response,raw_error=excluded.raw_error`)
  const insertBatch = db.transaction((events: EventRecord[]) => events.forEach((event) => insert.run({phase:null,errorCode:null,diagnosticCode:null,inputText:null,outputText:null,rawRequest:null,rawResponse:null,rawError:null,...event})))
  return {
    insert(events: EventRecord[]) { insertBatch(events) },
    summary(from: string, to: string) {
      return db.prepare(`SELECT source,
        SUM(CASE WHEN operation NOT IN ('tool','assistant_diagnostic') THEN 1 ELSE 0 END) calls,
        SUM(CASE WHEN operation NOT IN ('tool','assistant_diagnostic') AND status='error' THEN 1 ELSE 0 END) errors,
        SUM(CASE WHEN operation='assistant_diagnostic' AND status='error' THEN 1 ELSE 0 END) assistantDiagnostics,
        SUM(input_tokens) inputTokens,SUM(output_tokens) outputTokens,SUM(cost_rub) costRub,
        SUM(cost_quality='unknown' AND operation NOT IN ('tool','assistant_diagnostic')) unknownCosts,
        AVG(CASE WHEN operation NOT IN ('tool','assistant_diagnostic') THEN duration_ms END) averageDurationMs
        FROM events WHERE started_at>=? AND started_at<? GROUP BY source`).all(from,to)
    },
    toolSummary(from:string,to:string) {
      return db.prepare(`SELECT source,tool_name toolName,COUNT(*) calls,SUM(status='error') errors,
        AVG(duration_ms) averageDurationMs FROM events WHERE started_at>=? AND started_at<?
        AND operation='tool' AND tool_name IS NOT NULL GROUP BY source,tool_name ORDER BY calls DESC,tool_name`).all(from,to)
    },
    top(from: string, to: string, sort: 'cost'|'duration', limit: number) {
      const field = sort === 'cost' ? 'cost_rub' : 'duration_ms'
      return db.prepare(`SELECT event_id eventId,trace_id traceId,started_at startedAt,source,operation,model,status,duration_ms durationMs,input_tokens inputTokens,output_tokens outputTokens,cost_rub costRub,cost_quality costQuality,phase,error_code errorCode,diagnostic_code diagnosticCode FROM events WHERE started_at>=? AND started_at<? AND model!='none' AND operation!='assistant_diagnostic' AND ${field} IS NOT NULL ORDER BY ${field} DESC LIMIT ?`).all(from,to,limit)
    },
    trace(id: string) { return db.prepare(`SELECT event_id eventId,trace_id traceId,started_at startedAt,finished_at finishedAt,source,operation,model,status,duration_ms durationMs,input_tokens inputTokens,output_tokens outputTokens,cost_rub costRub,cost_quality costQuality,tool_name toolName,phase,error_code errorCode,diagnostic_code diagnosticCode,input_text inputText,output_text outputText,raw_request rawRequest,raw_response rawResponse,raw_error rawError FROM events WHERE trace_id=? ORDER BY started_at,event_id`).all(id) },
    errors(from: string, to: string, limit: number) { return db.prepare(`SELECT event_id eventId,trace_id traceId,started_at startedAt,source,operation,model,status,duration_ms durationMs,tool_name toolName,phase,error_code errorCode,diagnostic_code diagnosticCode FROM events WHERE started_at>=? AND started_at<? AND status='error' AND error_code IS NOT NULL ORDER BY started_at DESC,event_id DESC LIMIT ?`).all(from,to,limit) },
    logs(filter: { from: string; to: string; limit: number; traceId?: string; errorCode?: string; operation?: string }) {
      const clauses=['started_at>=?','started_at<?']
      const values:unknown[]=[filter.from,filter.to]
      if(filter.traceId){clauses.push('trace_id=?');values.push(filter.traceId)}
      if(filter.errorCode){clauses.push('error_code=?');values.push(filter.errorCode)}
      if(filter.operation){clauses.push('operation=?');values.push(filter.operation)}
      values.push(filter.limit)
      return db.prepare(`SELECT event_id eventId,trace_id traceId,started_at startedAt,source,operation,model,status,duration_ms durationMs,tool_name toolName,phase,error_code errorCode,diagnostic_code diagnosticCode FROM events WHERE ${clauses.join(' AND ')} ORDER BY started_at DESC,event_id DESC LIMIT ?`).all(...values)
    },
    recent(from: string) { return db.prepare(`SELECT source,operation,status,cost_rub costRub,started_at startedAt FROM events WHERE started_at>=? AND operation NOT IN ('tool','assistant_diagnostic') ORDER BY started_at DESC LIMIT 1000`).all(from) },
    recentStats(from: string) {
      return db.prepare(`SELECT COUNT(*) calls,SUM(status='error') errors FROM events WHERE started_at>=? AND operation NOT IN ('tool','assistant_diagnostic') AND status IN ('success','error')`).get(from) as {calls:number;errors:number}
    },
    getSetting(key: string) { return db.prepare('SELECT value FROM settings WHERE key=?').get(key) as { value: string } | undefined },
    setSetting(key: string, value: string) { db.prepare('INSERT INTO settings VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key,value) },
    wasDelivered(key: string) { return Boolean(db.prepare('SELECT 1 FROM deliveries WHERE delivery_key=?').get(key)) },
    markDelivered(key: string) { db.prepare('INSERT OR IGNORE INTO deliveries VALUES(?,?)').run(key,new Date().toISOString()) },
    prune(before: string) {
      const deleted=db.prepare('DELETE FROM events WHERE started_at<?').run(before).changes
      db.prepare(`UPDATE events SET input_text=NULL,output_text=NULL WHERE started_at<?`).run(new Date(Date.now()-7*86400000).toISOString())
      db.prepare(`UPDATE events SET raw_request=NULL,raw_response=NULL,raw_error=NULL WHERE started_at<?`).run(new Date(Date.now()-7*86400000).toISOString())
      return deleted
    },
    close() { db.close() },
  }
}
