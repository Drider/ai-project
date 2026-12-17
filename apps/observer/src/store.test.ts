import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { afterEach, describe, expect, it } from 'vitest'
import { openTelemetryStore, type EventRecord } from './store.ts'

const directories: string[] = []
afterEach(() => { for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true }) })

function legacyDatabasePath() {
  const directory = mkdtempSync(join(tmpdir(), 'observer-store-test-'))
  directories.push(directory)
  const path = join(directory, 'telemetry.sqlite')
  const db = new Database(path)
  db.exec(`CREATE TABLE events (
    event_id TEXT PRIMARY KEY, trace_id TEXT NOT NULL, started_at TEXT NOT NULL,
    finished_at TEXT, source TEXT NOT NULL, operation TEXT NOT NULL, model TEXT NOT NULL,
    status TEXT NOT NULL, duration_ms INTEGER, input_tokens INTEGER, output_tokens INTEGER,
    cost_rub REAL, cost_quality TEXT NOT NULL, tool_name TEXT, input_text TEXT, output_text TEXT
  )`)
  db.close()
  return path
}

function event(eventId: string, operation: string, status: string, input: Partial<EventRecord> = {}): EventRecord {
  const timestamp = '2026-12-17T12:00:00.000Z'
  return {
    eventId, traceId: 'turn-123', startedAt: timestamp, finishedAt: timestamp,
    source: 'service', operation, model: 'deepseek/test', status, durationMs: 120,
    inputTokens: null, outputTokens: null, costRub: null, costQuality: 'unknown', toolName: null,
    ...input,
  }
}

describe('telemetry diagnostic events', () => {
  it('migrates existing event tables and exposes correlated assistant failure details', () => {
    const store = openTelemetryStore(legacyDatabasePath())
    try {
      store.insert([
        event('model-1', 'assistant', 'success', { phase: 'model_call' }),
        event('validation-1', 'assistant_diagnostic', 'error', { phase: 'reply_validation', errorCode: 'invalid_reply', diagnosticCode: 'plain_text_without_evidence' }),
        event('tool-1', 'tool', 'error', { model: 'none', toolName: 'get_place', phase: 'tool_execution', errorCode: 'not_found' }),
      ])

      expect(store.trace('turn-123')).toEqual(expect.arrayContaining([
        expect.objectContaining({ eventId: 'validation-1', traceId: 'turn-123', phase: 'reply_validation', errorCode: 'invalid_reply', diagnosticCode: 'plain_text_without_evidence' }),
      ]))
      expect(store.errors('2026-12-17T00:00:00.000Z', '2026-12-18T00:00:00.000Z', 20)).toEqual(expect.arrayContaining([
        expect.objectContaining({ eventId: 'validation-1', operation: 'assistant_diagnostic', errorCode: 'invalid_reply' }),
        expect.objectContaining({ eventId: 'tool-1', operation: 'tool', errorCode: 'not_found' }),
      ]))
      expect(store.summary('2026-12-17T00:00:00.000Z', '2026-12-18T00:00:00.000Z')).toEqual([
        expect.objectContaining({ source: 'service', calls: 1, errors: 0, assistantDiagnostics: 1 }),
      ])
    } finally { store.close() }
  })

  it('counts every completed call in an error window independently of the recent list cap',()=>{
    const store=openTelemetryStore(legacyDatabasePath())
    const rows=Array.from({length:1105},(_,index)=>event(`call-${index}`,'assistant',index<5?'error':'success',{startedAt:new Date(Date.parse('2026-12-17T12:00:00.000Z')+index).toISOString()}))
    try {
      store.insert(rows)
      expect(store.recent('2026-12-17T00:00:00.000Z')).toHaveLength(1000)
      expect(store.recentStats('2026-12-17T00:00:00.000Z')).toEqual({calls:1105,errors:5})
    } finally {store.close()}
  })

  it('aggregates tool names and errors without counting tools as model requests',()=>{
    const store=openTelemetryStore(legacyDatabasePath())
    try {
      store.insert([
        event('model','observer','success',{source:'observer',operation:'observer',traceId:'trace-tools',inputTokens:40,outputTokens:10,costRub:0.1,costQuality:'reported'}),
        event('tool-1','tool','success',{source:'observer',operation:'tool',traceId:'trace-tools',model:'none',toolName:'get_errors'}),
        event('tool-2','tool','error',{source:'observer',operation:'tool',traceId:'trace-tools',model:'none',toolName:'get_errors'}),
        event('tool-3','tool','success',{source:'observer',operation:'tool',traceId:'trace-tools',model:'none',toolName:'get_trace'}),
      ])
      expect(store.summary('2026-12-17T00:00:00.000Z','2026-12-18T00:00:00.000Z')).toEqual([
        expect.objectContaining({source:'observer',calls:1,errors:0,inputTokens:40,outputTokens:10}),
      ])
      expect(store.toolSummary('2026-12-17T00:00:00.000Z','2026-12-18T00:00:00.000Z')).toEqual([
        expect.objectContaining({source:'observer',toolName:'get_errors',calls:2,errors:1}),
        expect.objectContaining({source:'observer',toolName:'get_trace',calls:1,errors:0}),
      ])
      expect(store.trace('trace-tools')).toHaveLength(4)
    } finally {store.close()}
  })
})
