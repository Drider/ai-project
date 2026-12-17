import { mkdir } from 'node:fs/promises'
import { dirname } from 'node:path'
import { serve } from '@hono/node-server'
import { Hono } from 'hono'
import { z } from 'zod'
import { openTelemetryStore, type EventRecord } from './store.ts'
import { startTelegram } from './telegram.ts'
import { startScheduler } from './scheduler.ts'
import { createObserverMemory, readContextSettings } from './memory.ts'
import { openControlRepository } from './control/repository.ts'
import { validateObserverSetting } from './setting-validation.ts'
import { assertConfirmedSettingChange } from './control/actions.ts'
import { internalTokenFor } from './internal-auth.ts'

const token = process.env.MONITORING_API_TOKEN
if (!token || token.length < 32) throw new Error('MONITORING_API_TOKEN must contain at least 32 characters')
const controlToken=process.env.OBSERVER_CONTROL_TOKEN
if(controlToken&&controlToken.length<32)throw new Error('OBSERVER_CONTROL_TOKEN must contain at least 32 characters')
const internalTokens={
  legacy:token,
  read:process.env.MONITORING_READ_TOKEN,
  ingest:process.env.MONITORING_INGEST_TOKEN,
  settings:process.env.MONITORING_SETTINGS_TOKEN,
  control:controlToken,
}
const port = Number(process.env.MONITORING_PORT ?? 3100)
const path = process.env.MONITORING_DB ?? '/data/telemetry.sqlite'
await mkdir(dirname(path), { recursive: true })
const store = openTelemetryStore(path)
const memory = createObserverMemory(process.env.OBSERVER_MEMORY_DB ?? '/data/observer-memory.sqlite')
const controlPath=process.env.OBSERVER_CONTROL_DB ?? '/data/observer-control.sqlite'
await mkdir(dirname(controlPath),{recursive:true})
const control = openControlRepository(controlPath)
readContextSettings()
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
  .use('*', async (c,next) => {
    if(c.req.path.startsWith('/internal/')) {
      const expected=internalTokenFor(c.req.path,c.req.method,internalTokens)
      if(!expected||c.req.header('authorization')!==`Bearer ${expected}`)return c.json({error:'unauthorized'},401)
    }
    await next()
  })
  .get('/internal/control/jobs', (c) => {
    return c.json({jobs:control.runnable()})
  })
  .post('/internal/control/jobs/:id/claim', async (c) => {
    const body=await c.req.json().catch(()=>null)
    const parsed=z.object({executorId:z.string().regex(/^[A-Za-z0-9._-]{1,80}$/u)}).safeParse(body)
    if(!parsed.success)return c.json({error:'invalid_claim'},400)
    try {return c.json({job:control.claim(c.req.param('id'),parsed.data.executorId)})}
    catch(error) {return c.json({error:error instanceof Error?error.message:'claim_failed'},409)}
  })
  .post('/internal/control/jobs/:id/complete', async (c) => {
    const body=await c.req.json().catch(()=>null)
    const parsed=z.object({executorId:z.string().regex(/^[A-Za-z0-9._-]{1,80}$/u),state:z.enum(['succeeded','rolled_back','failed']),result:z.unknown()}).safeParse(body)
    if(!parsed.success)return c.json({error:'invalid_job_result'},400)
    if(JSON.stringify(parsed.data.result).length>16*1024)return c.json({error:'job_result_too_large'},413)
    try {return c.json({job:control.complete({id:c.req.param('id'),executorId:parsed.data.executorId,state:parsed.data.state,result:parsed.data.result})})}
    catch(error) {return c.json({error:error instanceof Error?error.message:'completion_failed'},409)}
  })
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
    return c.json({ from: parsed.data.from, to: parsed.data.to, updatedAt: new Date().toISOString(), rows: store.summary(parsed.data.from,parsed.data.to), toolCalls:store.toolSummary(parsed.data.from,parsed.data.to) })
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
  .get('/internal/logs', (c) => {
    const parsed = range.extend({ limit:z.coerce.number().int().min(1).max(100).default(50), traceId:z.string().regex(/^[A-Za-z0-9._:-]{1,100}$/u).optional(), errorCode:z.string().regex(/^[A-Za-z0-9._-]{1,80}$/u).optional(), operation:z.string().regex(/^[A-Za-z0-9._-]{1,40}$/u).optional() }).safeParse(c.req.query())
    if (!parsed.success || Date.parse(parsed.data.to)<=Date.parse(parsed.data.from) || Date.parse(parsed.data.to)-Date.parse(parsed.data.from)>31*86400000) return c.json({error:'invalid_range'},400)
    return c.json({from:parsed.data.from,to:parsed.data.to,updatedAt:new Date().toISOString(),rows:store.logs(parsed.data)})
  })
  .get('/internal/traces/:id', (c) => c.json({ traceId:c.req.param('id'),events:store.trace(c.req.param('id')) }))
  .get('/internal/settings/collection', (c) => c.json({ captureContent: store.getSetting('captureContent')?.value === 'true', captureRaw: store.getSetting('captureRaw')?.value === 'true', version: store.getSetting('version')?.value ?? '1' }))
  .get('/internal/settings', (c) => c.json({
    budgetRub: Number(store.getSetting('budgetRub')?.value ?? '500'),
    consecutiveFailures: Number(store.getSetting('consecutiveFailures')?.value ?? '3'),
    errorRatePercent: Number(store.getSetting('errorRatePercent')?.value ?? '10'),
    errorWindowMinutes: Number(store.getSetting('errorWindowMinutes')?.value ?? '5'),
    minimumCalls: Number(store.getSetting('minimumCalls')?.value ?? '20'),
    version: Number(store.getSetting('version')?.value ?? '1'),
    reportTime: store.getSetting('reportTime')?.value ?? '10:00',
    captureContent: store.getSetting('captureContent')?.value === 'true',
    captureRaw: store.getSetting('captureRaw')?.value === 'true',
  }))
  .put('/internal/settings', async (c) => {
    const body = await c.req.json().catch(() => null)
    const parsed = z.object({ key: z.enum(['reportTime','budgetRub','consecutiveFailures','errorRatePercent','errorWindowMinutes','minimumCalls','captureContent','captureRaw']), value: z.union([z.number(),z.boolean(),z.string()]), changeId:z.string().uuid(), baseRevision:z.string().min(1).max(200) }).safeParse(body)
    if (!parsed.success) return c.json({error:'invalid_setting'},400)
    try {assertConfirmedSettingChange({change:control.get(parsed.data.changeId),ownerId:String(process.env.TELEGRAM_OWNER_ID??'0'),chatId:String(process.env.TELEGRAM_CHAT_ID??'0'),currentRevision:String(store.getSetting('version')?.value??'1'),key:parsed.data.key,value:parsed.data.value})}
    catch(error) {return c.json({error:error instanceof Error?error.message:'change_confirmation_required'},error instanceof Error&&error.message==='change_revision_conflict'?409:403)}
    try {validateObserverSetting(parsed.data.key,parsed.data.value)} catch {return c.json({error:'setting_out_of_range'},400)}
    if (parsed.data.key==='captureContent'||parsed.data.key==='captureRaw') store.setSetting(parsed.data.key,String(parsed.data.value))
    else if (parsed.data.key==='reportTime') {
      if (typeof parsed.data.value!=='string'||! /^(?:[01]\d|2[0-3]):[0-5]\d$/u.test(parsed.data.value)) return c.json({error:'setting_out_of_range'},400)
      store.setSetting(parsed.data.key,parsed.data.value)
    }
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
const stopTelegram = startTelegram(store,memory,control)
const stopScheduler = startScheduler(store)
const prune = setInterval(() => { store.prune(new Date(Date.now()-30*86400000).toISOString()); memory.prune(Date.now()) }, 3600000)
function close() { clearInterval(prune); stopTelegram(); stopScheduler(); server.close(() => { control.close(); memory.close(); store.close() }) }
process.once('SIGINT', close)
process.once('SIGTERM', close)
