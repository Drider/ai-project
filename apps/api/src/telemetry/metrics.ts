
import { AsyncLocalStorage } from 'node:async_hooks'
import type { createAiAdmission } from '../llm/admission.ts'
import { estimateCostRub, estimateTextTokens, reportedCostRub } from '../llm/pricing.ts'

type Operation = 'assistant' | 'ask' | 'recognize' | 'embedding'
type Outcome = 'success' | 'error'
type DiagnosticPhase = 'model_call' | 'reply_validation' | 'model_response' | 'tool_call_validation' | 'tool_execution' | 'turn_budget' | 'runner' | 'embedding_call'

const buckets = [0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60]
const calls = new Map<string, number>()
const aiRequests = new Map<string, number>()
const aiRequestDurations = new Map<string, { count: number; sum: number; buckets: number[] }>()
const durations = new Map<string, { count: number; sum: number; buckets: number[] }>()
const tokens = new Map<string, number>()
const costs = new Map<string, number>()
const toolCalls = new Map<string, number>()
let eventSink: ((event:Record<string,unknown>)=>void) | undefined
const traceContext = new AsyncLocalStorage<{ id: string; omitContent?: boolean }>()

export function configureTelemetrySink(sink:((event:Record<string,unknown>)=>void) | undefined) { eventSink=sink }

export function withTelemetryTrace<T>(traceId: string, operation: () => T, options?: { omitContent?: boolean }): T {
  return traceContext.run({ id: traceId, ...options }, operation)
}

function safeLabel(value: string): string {
  return value.replace(/[^a-zA-Z0-9._/-]/gu, '_').slice(0, 100) || 'unknown'
}

function key(...parts: string[]): string { return parts.map(safeLabel).join('\u0000') }

function record(model: string, operation: Operation, outcome: Outcome, durationSeconds: number, usage?: { inputTokens?: number; outputTokens?: number; totalTokens?: number }, cost?: number) {
  const labels = key(model, operation, outcome)
  calls.set(labels, (calls.get(labels) ?? 0) + 1)
  const histogram = durations.get(labels) ?? { count: 0, sum: 0, buckets: buckets.map(() => 0) }
  histogram.count += 1
  histogram.sum += durationSeconds
  buckets.forEach((bucket, index) => { if (durationSeconds <= bucket) histogram.buckets[index]! += 1 })
  durations.set(labels, histogram)
  if (usage?.inputTokens !== undefined) tokens.set(key(model, operation, 'input'), (tokens.get(key(model, operation, 'input')) ?? 0) + usage.inputTokens)
  if (usage?.outputTokens !== undefined) tokens.set(key(model, operation, 'output'), (tokens.get(key(model, operation, 'output')) ?? 0) + usage.outputTokens)
  if (usage?.totalTokens !== undefined) tokens.set(key(model, operation, 'total'), (tokens.get(key(model, operation, 'total')) ?? 0) + usage.totalTokens)
  if (cost !== undefined) costs.set(key(model, operation), (costs.get(key(model, operation)) ?? 0) + cost)
}

export function recordAiRequest(operation: 'ask' | 'recognize' | 'assistant' | 'photo_search', outcome: 'success' | 'error' | 'rejected' | 'replayed', durationSeconds: number): void {
  const labels = key(operation, outcome)
  aiRequests.set(labels, (aiRequests.get(labels) ?? 0) + 1)
  const histogram = aiRequestDurations.get(labels) ?? { count: 0, sum: 0, buckets: buckets.map(() => 0) }
  const duration = Math.max(0, durationSeconds)
  histogram.count++
  histogram.sum += duration
  buckets.forEach((bucket, index) => { if (duration <= bucket) histogram.buckets[index]!++ })
  aiRequestDurations.set(labels, histogram)
}

function tokenCount(value: unknown): number | undefined {
  const total = typeof value === 'number'
    ? value
    : value && typeof value === 'object' && 'total' in value
      ? (value as { total?: unknown }).total
      : undefined
  return typeof total === 'number' && Number.isFinite(total) && total >= 0
    ? Math.round(total)
    : undefined
}

function normalizeUsage(usage: unknown): { inputTokens?: number; outputTokens?: number; totalTokens?: number } | undefined {
  if (!usage || typeof usage !== 'object') return undefined
  const value = usage as { inputTokens?: unknown; outputTokens?: unknown; totalTokens?: unknown }
  const inputTokens = tokenCount(value.inputTokens)
  const outputTokens = tokenCount(value.outputTokens)
  const totalTokens = tokenCount(value.totalTokens)
  return {
    ...(inputTokens === undefined ? {} : { inputTokens }),
    ...(outputTokens === undefined ? {} : { outputTokens }),
    ...(totalTokens === undefined ? {} : { totalTokens }),
  }
}

function redactedText(value:string, limit=16384) {
  return value.replace(/\bBearer\s+[^\s"'<>]+/giu,'Bearer [redacted]')
    .replace(/(["']?(?:x-?api[_-]?key|api[_-]?key|authorization|access[_-]?token|refresh[_-]?token|token|client[_-]?secret|secret|password|cookie|set-cookie)["']?\s*[:=]\s*)["'][^"']*["']/giu,'$1"[redacted]"')
    .replace(/(["']?(?:x-?api[_-]?key|api[_-]?key|authorization|access[_-]?token|refresh[_-]?token|token|client[_-]?secret|secret|password|cookie|set-cookie)["']?\s*[:=]\s*)[^\s,;"'&]+/giu,'$1[redacted]')
    .replace(/([?&](?:api[_-]?key|access[_-]?token|authorization|token)=)[^&\s]+/giu,'$1[redacted]')
    .slice(0,limit)
}
function sanitizeDiagnosticValue(value: unknown, seen = new WeakSet<object>()): unknown {
  if (typeof value === 'string') return redactedText(value)
  if (!value || typeof value !== 'object') return value
  if (seen.has(value)) return '[circular]'
  seen.add(value)
  try {
    if (Array.isArray(value)) return value.map((entry) => sanitizeDiagnosticValue(entry, seen))
    const sensitiveKey = /^(?:x-?api[_-]?key|api[_-]?key|authorization|access[_-]?token|refresh[_-]?token|token|client[_-]?secret|secret|password|cookie|set-cookie|credentials?)$/iu
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, sensitiveKey.test(key) ? '[redacted]' : sanitizeDiagnosticValue(entry, seen)]))
  } finally { seen.delete(value) }
}
function diagnosticText(value: unknown, limit = 16384): string | null {
  if (value === undefined) return null
  try {
    const text=redactedText(JSON.stringify(sanitizeDiagnosticValue(value)) ?? String(value),Number.MAX_SAFE_INTEGER)
    return text.length<=limit?text:`${text.slice(0,limit-15)}...[truncated]`
  } catch { return '[unserializable]' }
}
function promptText(prompt:unknown) {
  if(!Array.isArray(prompt))return null
  const parts:string[]=[]
  for(const message of prompt) {
    if(!message||typeof message!=='object')continue
    const role=(message as {role?:unknown}).role
    if(role!=='user')continue
    const content=(message as {content?:unknown}).content
    if(typeof content==='string')parts.push(content)
    else if(Array.isArray(content))for(const item of content)if(item&&typeof item==='object'&&(item as {type?:unknown}).type==='text'&&typeof (item as {text?:unknown}).text==='string')parts.push((item as {text:string}).text)
  }
  return parts.length?redactedText(parts.join('\n')):null
}
function resultText(content:unknown) {
  if(!Array.isArray(content))return null
  const parts=content.filter((item):item is {type:string;text:string}=>Boolean(item&&typeof item==='object'&&(item as {type?:unknown}).type==='text'&&typeof (item as {text?:unknown}).text==='string')).map(item=>item.text)
  return parts.length?redactedText(parts.join('\n')):null
}
type EventDetails = {inputText?:string|null;outputText?:string|null;rawRequest?:string|null;rawResponse?:string|null;rawError?:string|null}
async function sendEvent(event: Record<string, unknown>, content?:EventDetails) {
  if(eventSink) {
    const baseURL=process.env.MONITORING_API_URL
    const token=process.env.MONITORING_READ_TOKEN??process.env.MONITORING_API_TOKEN
    if(content&&baseURL&&token) {
      try {
        const response=await fetch(`${baseURL}/internal/settings/collection`,{headers:{authorization:`Bearer ${token}`},signal:AbortSignal.timeout(1000)})
        const settings=await response.json() as {captureContent?:boolean;captureRaw?:boolean}
        if(response.ok) {
          if(settings.captureContent) Object.assign(event,{inputText:content.inputText,outputText:content.outputText})
          if(settings.captureRaw) Object.assign(event,{rawRequest:content.rawRequest,rawResponse:content.rawResponse,rawError:content.rawError})
        }
      }catch{}
    }
    try { eventSink(event) } catch { /* telemetry must not change the service response */ }
    return
  }
  const baseURL = process.env.MONITORING_API_URL
  const token = process.env.MONITORING_INGEST_TOKEN??process.env.MONITORING_API_TOKEN
  if (!baseURL || !token) return
  try {
    await fetch(`${baseURL}/internal/events`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify([event]),
      signal: AbortSignal.timeout(1500),
    })
  } catch { /* telemetry must not change the service response */ }
}

function emitModelEvent(model: string, operation: Operation, status: Outcome, startedAt: string, durationMs: number, usage?: { inputTokens?: number; outputTokens?: number }, cost?: number, content?:EventDetails, errorCode?: string) {
  const eventId = crypto.randomUUID()
  void sendEvent({
    eventId, traceId: traceContext.getStore()?.id ?? eventId, startedAt, finishedAt: new Date().toISOString(), source: 'service', operation, model,
    status, durationMs: Math.max(0, Math.round(durationMs)), inputTokens: usage?.inputTokens ?? null, outputTokens: usage?.outputTokens ?? null,
    costRub: cost ?? null, costQuality: cost === undefined ? 'unknown' : 'reported', toolName: null,
    phase: 'model_call', errorCode: errorCode ?? null, diagnosticCode: null,
  },content)
}

type AiAdmission = ReturnType<typeof createAiAdmission>

function promptEstimate(value: unknown): { text: string; images: number } {
  const strings: string[] = []
  let images = 0
  const visit = (item: unknown) => {
    if (typeof item === 'string') { strings.push(item); return }
    if (!item || typeof item !== 'object') return
    if (Array.isArray(item)) { item.forEach(visit); return }
    const record = item as Record<string, unknown>
    if (record.type === 'file' || record.type === 'image') { images++; return }
    for (const [name, child] of Object.entries(record)) if (name !== 'data' && name !== 'url') visit(child)
  }
  visit(value)
  return { text: strings.join('\n'), images }
}

function boundedCall(input: {
  doCall: () => Promise<any>
  params: Record<string, any>
  modelId: string
  operation: Operation
  admission?: AiAdmission
}): Promise<any> {
  if (!input.admission) return input.doCall()
  const originalSignal = input.params.abortSignal as AbortSignal | undefined
  const estimate = promptEstimate(input.params.prompt)
  const inputTokens = estimateTextTokens(estimate.text) + estimate.images * 16_000
  const outputLimit = input.params.maxOutputTokens ?? (input.operation === 'ask' && input.modelId === 'mistralai/mistral-nemo' ? 1024 : 4096)
  input.params.maxOutputTokens = Math.min(outputLimit, 4096)
  const maxCost = estimateCostRub(input.modelId, inputTokens, input.params.maxOutputTokens)
  if (maxCost === undefined) return Promise.reject(new Error(`Unknown Polza.ai tariff for model ${input.modelId}`))
  return input.admission.execute({
    operation: input.operation,
    modelId: input.modelId,
    estimatedCostMicroRub: Math.max(1, Math.ceil(maxCost * 1_000_000)),
    signal: originalSignal,
    timeoutMs: input.operation === 'recognize' ? 35_000 : input.operation === 'ask' ? 15_000 : input.operation === 'assistant' ? 20_000 : 6_000,
    maxRetries: 1,
    estimateCost: (result) => {
      const usage = result && typeof result === 'object' && 'usage' in result ? (result as { usage?: unknown }).usage : undefined
      if (!usage || typeof usage !== 'object') return undefined
      const tokens = usage as { inputTokens?: { total?: number }; outputTokens?: { total?: number } }
      if (typeof tokens.inputTokens?.total !== 'number' || typeof tokens.outputTokens?.total !== 'number') return undefined
      return estimateCostRub(input.modelId, tokens.inputTokens.total, tokens.outputTokens.total)
    },
    run: async (signal) => {
      input.params.abortSignal = signal
      try { return await input.doCall() }
      finally { input.params.abortSignal = originalSignal }
    },
  })
}

function capturesModelContent(operation: Operation): boolean {
  // Image calls can include the original bytes in either direction, including provider errors.
  return operation !== 'recognize' && !traceContext.getStore()?.omitContent
}

export function createModelMetricsMiddleware(operation: Operation, admission?: AiAdmission) {
  return {
    specificationVersion: 'v4' as const,
    async wrapGenerate({ doGenerate, model, params }: any) {
      const started = performance.now()
      const startedAt = new Date().toISOString()
      const captureContent = capturesModelContent(operation)
      try {
        const result = await boundedCall({ doCall: doGenerate, params, modelId: model.modelId, operation, admission })
        const usage = normalizeUsage(result.usage)
        const cost = reportedCostRub(result)
        record(model.modelId, operation, 'success', (performance.now() - started) / 1000, usage, cost)
        const rawRequest={source:result.request?.body===undefined?'sdk_call_parameters':'provider_request_body',body:result.request?.body??params}
        const rawResponse=result.response?.body===undefined?{source:'sdk_result',content:result.content,usage:result.usage,finishReason:result.finishReason,providerMetadata:result.providerMetadata}:{source:'provider_response_body',body:result.response.body}
        emitModelEvent(model.modelId, operation, 'success', startedAt, performance.now() - started, usage, cost, captureContent ? {inputText:promptText(params.prompt),outputText:resultText(result.content),rawRequest:diagnosticText(rawRequest,65536),rawResponse:diagnosticText(rawResponse,65536)} : undefined)
        return result
      } catch (error) {
        record(model.modelId, operation, 'error', (performance.now() - started) / 1000)
        const timedOut = error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')
        const rawError=error&&typeof error==='object'?error as Record<string,unknown>:{}
        emitModelEvent(model.modelId, operation, 'error', startedAt, performance.now() - started, undefined, undefined, captureContent ? {rawRequest:diagnosticText({source:rawError.requestBodyValues===undefined?'sdk_call_parameters':'provider_request_body_values',body:rawError.requestBodyValues??params},65536),rawError:diagnosticText({name:rawError.name,message:rawError.message,statusCode:rawError.statusCode,isRetryable:rawError.isRetryable,url:rawError.url,responseBody:rawError.responseBody,cause:rawError.cause},65536)} : undefined, timedOut ? 'provider_timeout' : 'provider_error')
        throw error
      }
    },
    async wrapStream({ doStream, model, params }: any) {
      const started = performance.now()
      const startedAt = new Date().toISOString()
      const captureContent = capturesModelContent(operation)
      try {
        const result = await boundedCall({ doCall: doStream, params, modelId: model.modelId, operation, admission })
        const rawParts: unknown[]=[]
        let rawPartLength=0
        let finished=false
        const stream = result.stream.pipeThrough(new TransformStream({
          transform(part, controller) {
            if(captureContent && rawPartLength<65536) {
              rawParts.push(part)
              rawPartLength+=JSON.stringify(part).length
            }
            if (part.type === 'finish') {
              finished=true
              const usage = normalizeUsage(part.usage ?? part.totalUsage)
              const cost = reportedCostRub(part)
              record(model.modelId, operation, 'success', (performance.now() - started) / 1000, usage, cost)
              emitModelEvent(model.modelId, operation, 'success', startedAt, performance.now() - started, usage,cost,captureContent ? {inputText:promptText(params.prompt),outputText:null,rawRequest:diagnosticText({source:result.request?.body===undefined?'sdk_call_parameters':'provider_request_body',body:result.request?.body??params},65536),rawResponse:diagnosticText({source:'sdk_stream_parts',parts:rawParts},65536)} : undefined)
            }
            controller.enqueue(part)
          },
          flush() {
            if(!finished) emitModelEvent(model.modelId, operation, 'error', startedAt, performance.now() - started,undefined,undefined,captureContent ? {rawRequest:diagnosticText({source:result.request?.body===undefined?'sdk_call_parameters':'provider_request_body',body:result.request?.body??params},65536),rawResponse:diagnosticText({source:'sdk_stream_parts',parts:rawParts},65536),rawError:'stream_ended_without_finish'} : undefined,'provider_error')
          },
        }))
        return { ...result, stream }
      } catch (error) {
        record(model.modelId, operation, 'error', (performance.now() - started) / 1000)
        const rawError=error&&typeof error==='object'?error as Record<string,unknown>:{}
        emitModelEvent(model.modelId, operation, 'error', startedAt, performance.now() - started, undefined, undefined, captureContent ? {rawRequest:diagnosticText({source:rawError.requestBodyValues===undefined?'sdk_call_parameters':'provider_request_body_values',body:rawError.requestBodyValues??params},65536),rawError:diagnosticText({name:rawError.name,message:rawError.message,statusCode:rawError.statusCode,isRetryable:rawError.isRetryable,url:rawError.url,responseBody:rawError.responseBody,cause:rawError.cause},65536)} : undefined, 'provider_error')
        throw error
      }
    },
  }
}

export function recordEmbeddingMetrics(model: string, outcome: Outcome, durationSeconds: number, inputTokens?: number, cost?: number) {
  record(model, 'embedding', outcome, durationSeconds, inputTokens === undefined ? undefined : { inputTokens, totalTokens: inputTokens }, cost)
  const eventId = crypto.randomUUID()
  const now = new Date().toISOString()
  void sendEvent({ eventId, traceId: traceContext.getStore()?.id ?? eventId, startedAt: now, finishedAt: now, source: 'service', operation: 'embedding', model, status: outcome, durationMs: Math.round(durationSeconds * 1000), inputTokens: inputTokens ?? null, outputTokens: null, costRub: cost ?? null, costQuality: cost === undefined ? 'unknown' : 'reported', toolName: null, phase: 'embedding_call', errorCode: outcome === 'error' ? 'embedding_error' : null, diagnosticCode: null })
}

export function recordToolMetrics(name: string, outcome: string, durationSeconds: number, traceId?: string, errorCode?: string, input?: unknown, output?: unknown) {
  const labels = key(name, outcome)
  toolCalls.set(labels, (toolCalls.get(labels) ?? 0) + 1)
  const histogramKey = key('tool', name, outcome)
  const histogram = durations.get(histogramKey) ?? { count: 0, sum: 0, buckets: buckets.map(() => 0) }
  histogram.count += 1
  histogram.sum += durationSeconds
  buckets.forEach((bucket, index) => { if (durationSeconds <= bucket) histogram.buckets[index]! += 1 })
  durations.set(histogramKey, histogram)
  const eventId = crypto.randomUUID()
  const timestamp = new Date().toISOString()
  void sendEvent({ eventId, traceId: traceId ?? traceContext.getStore()?.id ?? eventId, startedAt: timestamp, finishedAt: timestamp, source: 'service', operation: 'tool', model: 'none', status: outcome, durationMs: Math.round(durationSeconds*1000), inputTokens: null, outputTokens: null, costRub: null, costQuality: 'unknown', toolName: name, phase: 'tool_execution', errorCode: errorCode ?? null, diagnosticCode: null }, { inputText: diagnosticText(input), outputText: diagnosticText(output),rawRequest:diagnosticText(input,65536),rawResponse:diagnosticText(output,65536) })
}

export function recordAssistantFailure(input: {
  model: string
  traceId: string
  startedAt: string
  durationMs: number
  phase: DiagnosticPhase
  errorCode: string
  diagnosticCode?: string
}) {
  const eventId = crypto.randomUUID()
  void sendEvent({
    eventId,
    traceId: input.traceId,
    startedAt: input.startedAt,
    finishedAt: new Date().toISOString(),
    source: 'service',
    operation: 'assistant_diagnostic',
    model: input.model,
    status: 'error',
    durationMs: Math.max(0, Math.round(input.durationMs)),
    inputTokens: null,
    outputTokens: null,
    costRub: null,
    costQuality: 'unknown',
    toolName: null,
    phase: input.phase,
    errorCode: input.errorCode.slice(0, 80),
    diagnosticCode: input.diagnosticCode?.replace(/[^a-zA-Z0-9._-]/gu, '_').slice(0, 80) ?? null,
  })
}

function labels(model: string, operation: string, outcome?: string): string {
  return `model="${model}",operation="${operation}"${outcome === undefined ? '' : `,outcome="${outcome}"`}`
}

export function renderMetrics(): string {
  const lines = [
    '# HELP gde_llm_calls_total Model calls completed by outcome.',
    '# TYPE gde_llm_calls_total counter',
  ]
  for (const [encoded, value] of calls) {
    const [model, operation, outcome] = encoded.split('\u0000')
    lines.push(`gde_llm_calls_total{${labels(model!, operation!, outcome!)}} ${value}`)
  }
  lines.push('# HELP gde_tool_calls_total Tool invocations by outcome.', '# TYPE gde_tool_calls_total counter')
  for (const [encoded, value] of toolCalls) {
    const [name, outcome] = encoded.split('\u0000')
    lines.push(`gde_tool_calls_total{name="${name}",outcome="${outcome}"} ${value}`)
  }
  lines.push('# HELP gde_ai_requests_total User requests handled by outcome.', '# TYPE gde_ai_requests_total counter')
  for (const [encoded, value] of aiRequests) {
    const [operation, outcome] = encoded.split('\u0000')
    lines.push(`gde_ai_requests_total{operation="${operation}",outcome="${outcome}"} ${value}`)
  }
  lines.push('# HELP gde_ai_request_duration_seconds End-to-end user AI request duration.', '# TYPE gde_ai_request_duration_seconds histogram')
  for (const [encoded, histogram] of aiRequestDurations) {
    const [operation, outcome] = encoded.split('\u0000')
    const labels = `operation="${operation}",outcome="${outcome}"`
    histogram.buckets.forEach((count, index) => lines.push(`gde_ai_request_duration_seconds_bucket{${labels},le="${buckets[index]}"} ${count}`))
    lines.push(`gde_ai_request_duration_seconds_bucket{${labels},le="+Inf"} ${histogram.count}`)
    lines.push(`gde_ai_request_duration_seconds_sum{${labels}} ${histogram.sum}`)
    lines.push(`gde_ai_request_duration_seconds_count{${labels}} ${histogram.count}`)
  }
  lines.push('# HELP gde_llm_duration_seconds Model call duration.', '# TYPE gde_llm_duration_seconds histogram')
  for (const [encoded, histogram] of durations) {
    const parts = encoded.split('\u0000')
    const isTool = parts[0] === 'tool'
    const metric = isTool ? 'gde_tool_duration_seconds' : 'gde_llm_duration_seconds'
    const baseLabels = isTool ? `name="${parts[1]}",outcome="${parts[2]}"` : labels(parts[0]!, parts[1]!, parts[2]!)
    histogram.buckets.forEach((count, index) => lines.push(`${metric}_bucket{${baseLabels},le="${buckets[index]}"} ${count}`))
    lines.push(`${metric}_bucket{${baseLabels},le="+Inf"} ${histogram.count}`)
    lines.push(`${metric}_sum{${baseLabels}} ${histogram.sum}`)
    lines.push(`${metric}_count{${baseLabels}} ${histogram.count}`)
  }
  lines.push('# HELP gde_llm_tokens_total Tokens reported by the model provider.', '# TYPE gde_llm_tokens_total counter')
  for (const [encoded, value] of tokens) {
    const [model, operation, direction] = encoded.split('\u0000')
    lines.push(`gde_llm_tokens_total{model="${model}",operation="${operation}",direction="${direction}"} ${value}`)
  }
  lines.push('# HELP gde_llm_cost_rub_total Reported provider cost in rubles.', '# TYPE gde_llm_cost_rub_total counter')
  for (const [encoded, value] of costs) {
    const [model, operation] = encoded.split('\u0000')
    lines.push(`gde_llm_cost_rub_total{model="${model}",operation="${operation}"} ${value}`)
  }
  lines.push('# HELP gde_telemetry_outbox_events Number of pending telemetry events.', '# TYPE gde_telemetry_outbox_events gauge',`gde_telemetry_outbox_events ${Number(process.env.TELEMETRY_OUTBOX_SIZE??0)}`)
  return `${lines.join('\n')}\n`
}
