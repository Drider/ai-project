import { mkdir } from 'node:fs/promises'
import { dirname } from 'node:path'
import { serve } from '@hono/node-server'
import { Hono } from 'hono'
import { bearerAuth } from 'hono/bearer-auth'
import { z } from 'zod'
import { openTelemetryStore, type EventRecord } from './store.ts'
import { startTelegram } from './telegram.ts'
import { startScheduler } from './scheduler.ts'

const token = process.env.MONITORING_API_TOKEN
if (!token || token.length < 32) throw new Error('MONITORING_API_TOKEN must contain at least 32 characters')
const port = Number(process.env.MONITORING_PORT ?? 3100)
const path = process.env.MONITORING_DB ?? '/data/telemetry.sqlite'
await mkdir(dirname(path), { recursive: true })
const store = openTelemetryStore(path)
const eventSchema = z.object({
  eventId: z.string().min(1).max(100), traceId: z.string().min(1).max(100), startedAt: z.string().datetime(),
  finishedAt: z.string().datetime().nullable(), source: z.enum(['service','observer']), operation: z.string().min(1).max(40),
  model: z.string().min(1).max(100), status: z.string().min(1).max(30), durationMs: z.number().int().nonnegative().nullable(),
  inputTokens: z.number().int().nonnegative().nullable(), outputTokens: z.number().int().nonnegative().nullable(),
  costRub: z.number().nonnegative().nullable(), costQuality: z.enum(['reported','estimated','unknown']), toolName: z.string().max(80).nullable(),
  phase: z.string().max(40).nullable().optional(),
  errorCode: z.string().regex(/^[A-Za-z0-9._-]+$/u).max(80).nullable().optional(),
  diagnosticCode: z.string().regex(/^[A-Za-z0-9._-]+$/u).max(80).nullable().optional(),
  inputText: z.string().max(16384).nullable().optional(), outputText: z.string().max(16384).nullable().optional(),
  rawRequest: z.string().max(65536).nullable().optional(), rawResponse: z.string().max(65536).nullable().optional(), rawError: z.string().max(65536).nullable().optional(),
})
const eventsSchema = z.array(eventSchema).min(1).max(500)
const range = z.object({ from: z.string().datetime(), to: z.string().datetime() })
const api = new Hono()
  .get('/health', (c) => c.json({ status: 'ok' }))
  .get('/metrics', (c) => c.text('# HELP observer_up Observer API process health.\n# TYPE observer_up gauge\nobserver_up 1\n'))
  .use('*', bearerAuth({ token }))
  .post('/internal/events', async (c) => {
    const body = await c.req.json().catch(() => null)
    const parsed = eventsSchema.safeParse(body)
    if (!parsed.success) return c.json({ error: 'invalid_events' }, 400)
    store.insert(parsed.data as EventRecord[])
    return c.json({ accepted: parsed.data.length })
  })
  .get('/internal/summary', (c) => {
    const parsed = range.safeParse(c.req.query())
    if (!parsed.success || Date.parse(parsed.data.to) <= Date.parse(parsed.data.from) || Date.parse(parsed.data.to)-Date.parse(parsed.data.from)>31*86400000) return c.json({ error: 'invalid_range' },400)
    return c.json({ from: parsed.data.from, to: parsed.data.to, updatedAt: new Date().toISOString(), rows: store.summary(parsed.data.from,parsed.data.to) })
  })
  .get('/internal/requests', (c) => {
    const parsed = range.extend({ sort: z.enum(['cost','duration']).default('cost'), limit: z.coerce.number().int().min(1).max(100).default(10) }).safeParse(c.req.query())
    if (!parsed.success || Date.parse(parsed.data.to) <= Date.parse(parsed.data.from) || Date.parse(parsed.data.to)-Date.parse(parsed.data.from)>31*86400000) return c.json({ error: 'invalid_range' },400)
    return c.json({ from:parsed.data.from,to:parsed.data.to,sort:parsed.data.sort,rows:store.top(parsed.data.from,parsed.data.to,parsed.data.sort,parsed.data.limit) })
  })
  .get('/internal/errors', (c) => {
    const parsed = range.extend({ limit: z.coerce.number().int().min(1).max(100).default(20) }).safeParse(c.req.query())
    if (!parsed.success || Date.parse(parsed.data.to) <= Date.parse(parsed.data.from) || Date.parse(parsed.data.to)-Date.parse(parsed.data.from)>31*86400000) return c.json({ error: 'invalid_range' },400)
    return c.json({ from:parsed.data.from,to:parsed.data.to,rows:store.errors(parsed.data.from,parsed.data.to,parsed.data.limit) })
  })
  .get('/internal/traces/:id', (c) => c.json({ traceId:c.req.param('id'),events:store.trace(c.req.param('id')) }))
  .get('/internal/settings/collection', (c) => c.json({ captureContent: store.getSetting('captureContent')?.value === 'true', captureRaw: store.getSetting('captureRaw')?.value === 'true', version: store.getSetting('version')?.value ?? '1' }))
  .get('/internal/settings', (c) => c.json({
    budgetRub: Number(store.getSetting('budgetRub')?.value ?? '500'),
    consecutiveFailures: Number(store.getSetting('consecutiveFailures')?.value ?? '3'),
    errorRatePercent: Number(store.getSetting('errorRatePercent')?.value ?? '10'),
    errorWindowMinutes: Number(store.getSetting('errorWindowMinutes')?.value ?? '5'),
    minimumCalls: Number(store.getSetting('minimumCalls')?.value ?? '20'),
    captureContent: store.getSetting('captureContent')?.value === 'true',
    captureRaw: store.getSetting('captureRaw')?.value === 'true',
  }))
  .put('/internal/settings', async (c) => {
    const body = await c.req.json().catch(() => null)
    const parsed = z.object({ key: z.enum(['budgetRub','consecutiveFailures','errorRatePercent','errorWindowMinutes','minimumCalls','captureContent','captureRaw']), value: z.union([z.number(),z.boolean()]) }).safeParse(body)
    if (!parsed.success) return c.json({error:'invalid_setting'},400)
    if (parsed.data.key==='captureContent'||parsed.data.key==='captureRaw') store.setSetting(parsed.data.key,String(parsed.data.value))
    else {
      const bounds: Record<string,[number,number]> = { budgetRub:[1,100000], consecutiveFailures:[1,20], errorRatePercent:[1,100], errorWindowMinutes:[1,60], minimumCalls:[1,10000] }
      const [min,max] = bounds[parsed.data.key]!
      const value = Number(parsed.data.value)
      if (!Number.isFinite(value)||value<min||value>max) return c.json({error:'setting_out_of_range'},400)
      store.setSetting(parsed.data.key,String(value))
    }
    store.setSetting('version',String(Number(store.getSetting('version')?.value??'1')+1))
    return c.json({ok:true})
  })

const server = serve({ fetch: api.fetch, port }, () => console.log(`Monitoring API listening on ${port}`))
const stopTelegram = startTelegram(store)
const stopScheduler = startScheduler(store)
const prune = setInterval(() => { store.prune(new Date(Date.now()-30*86400000).toISOString()) }, 3600000)
function close() { clearInterval(prune); stopTelegram(); stopScheduler(); server.close(() => store.close()) }
process.once('SIGINT', close)
process.once('SIGTERM', close)
