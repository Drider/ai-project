import Database from 'better-sqlite3'

type Event = Record<string, unknown> & { eventId: string }

function normalizedTokenCount(value: unknown): number | null {
  const total = typeof value === 'number'
    ? value
    : value && typeof value === 'object' && 'total' in value
      ? (value as { total?: unknown }).total
      : undefined
  return typeof total === 'number' && Number.isFinite(total) && total >= 0 ? Math.round(total) : null
}

function normalizeEvent(event: Record<string, unknown>): Record<string, unknown> {
  const durationMs = event.durationMs
  return {
    ...event,
    durationMs: typeof durationMs === 'number' && Number.isFinite(durationMs) && durationMs >= 0 ? Math.round(durationMs) : null,
    inputTokens: normalizedTokenCount(event.inputTokens),
    outputTokens: normalizedTokenCount(event.outputTokens),
  }
}

export function createTelemetryOutbox(path: string, config: { endpoint?: string; token?: string; maxEvents?: number } = {}) {
  const endpoint = config.endpoint ?? process.env.MONITORING_API_URL
  const token = config.token ?? process.env.MONITORING_INGEST_TOKEN ?? process.env.MONITORING_API_TOKEN
  const maxEvents = config.maxEvents ?? 100_000
  const db = new Database(path)
  db.pragma('journal_mode = WAL')
  db.exec(`CREATE TABLE IF NOT EXISTS telemetry_outbox(event_id TEXT PRIMARY KEY, payload TEXT NOT NULL, created_at TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS telemetry_outbox_created_idx ON telemetry_outbox(created_at);`)
  const add = db.prepare('INSERT OR IGNORE INTO telemetry_outbox VALUES(?,?,?)')
  const initialSize=(db.prepare('SELECT COUNT(*) count FROM telemetry_outbox').get() as {count:number}).count
  process.env.TELEMETRY_OUTBOX_SIZE=String(Math.min(initialSize,maxEvents))
  let dropped = 0

  return {
    enqueue(event: Event) {
      add.run(event.eventId, JSON.stringify(normalizeEvent(event)), new Date().toISOString())
      const current = db.prepare('SELECT COUNT(*) count FROM telemetry_outbox').get() as { count:number }
      if(current.count>maxEvents) {
        const excess=current.count-maxEvents
        dropped+=db.prepare('DELETE FROM telemetry_outbox WHERE event_id IN (SELECT event_id FROM telemetry_outbox ORDER BY created_at LIMIT ?)').run(excess).changes
      }
      process.env.TELEMETRY_OUTBOX_SIZE=String(Math.min(current.count,maxEvents))
    },
    async flush(signal?:AbortSignal):Promise<number> {
      if(!endpoint||!token)return 0
      const rows=db.prepare('SELECT event_id,payload FROM telemetry_outbox ORDER BY created_at LIMIT 100').all() as Array<{event_id:string;payload:string}>
      if(rows.length===0)return 0
      const payload = rows.map((row) => normalizeEvent(JSON.parse(row.payload) as Record<string, unknown>))
      const response=await fetch(`${endpoint}/internal/events`,{method:'POST',headers:{authorization:`Bearer ${token}`,'content-type':'application/json'},body:JSON.stringify(payload),signal:signal??AbortSignal.timeout(5000)})
      if(!response.ok)throw new Error(`telemetry_ingest_${response.status}`)
      const remove=db.prepare('DELETE FROM telemetry_outbox WHERE event_id=?')
      const transaction=db.transaction((ids:string[])=>ids.forEach(id=>remove.run(id)))
      transaction(rows.map(row=>row.event_id))
      process.env.TELEMETRY_OUTBOX_SIZE=String((db.prepare('SELECT COUNT(*) count FROM telemetry_outbox').get() as {count:number}).count)
      return rows.length
    },
    size(){return (db.prepare('SELECT COUNT(*) count FROM telemetry_outbox').get() as {count:number}).count},
    dropped(){return dropped},
    close(){db.close()},
  }
}
