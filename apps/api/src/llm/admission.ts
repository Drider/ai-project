import { randomUUID } from 'node:crypto'
import type Database from 'better-sqlite3'
import { LlmError } from './errors.ts'

const MICRO_RUB = 1_000_000
const MOSCOW_OFFSET_MS = 3 * 60 * 60 * 1000

export interface AdmissionConfig {
  now?: () => Date
  userRequestLimit?: number
  dailyBudgetMicroRub?: number
  reserveMicroRub?: number
  maxConcurrent?: number
  maxQueue?: number
  queueTimeoutMs?: number
  attemptTimeoutMs?: number
  maxRetries?: number
  circuitFailureThreshold?: number
  circuitOpenMs?: number
  cacheTtlMs?: number
  cacheMaxEntries?: number
  cacheMaxBytes?: number
}

interface ExecuteInput<T> {
  operation: string
  modelId: string
  estimatedCostMicroRub: number
  signal?: AbortSignal
  timeoutMs?: number
  maxRetries?: number
  estimateCost?: (value: T) => number | undefined
  run(signal: AbortSignal): Promise<T>
}

interface CacheEntry<T> {
  value: T
  expiresAt: number
  size: number
}

interface Waiter {
  resolve(release: () => void): void
  reject(error: Error): void
  signal?: AbortSignal
  timeout: ReturnType<typeof setTimeout>
  abort?: () => void
}

function moscowDay(date: Date): string {
  return new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'Europe/Moscow', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(date)
}

function nextMoscowMidnight(date: Date): string {
  const day = moscowDay(date)
  return new Date(Date.parse(`${day}T00:00:00+03:00`) + 86_400_000).toISOString()
}

function reportedCost(value: unknown, depth = 0): number | undefined {
  if (!value || typeof value !== 'object' || depth > 5) return undefined
  for (const [key, candidate] of Object.entries(value)) {
    if (/^(?:cost_rub|costRub)$/iu.test(key) && (typeof candidate === 'number' || typeof candidate === 'string')) {
      const cost = Number(candidate)
      if (Number.isFinite(cost) && cost >= 0) return cost
    }
    const nested = reportedCost(candidate, depth + 1)
    if (nested !== undefined) return nested
  }
  return undefined
}

function isTransient(error: unknown): boolean {
  let current = error
  while (current instanceof Error) {
    const value = current as Error & { statusCode?: number; isRetryable?: boolean }
    if (value.isRetryable === true || value.statusCode === 408 || value.statusCode === 429 || (value.statusCode !== undefined && value.statusCode >= 500)) return true
    if (value.statusCode !== undefined) return false
    current = value.cause
  }
  return true
}

function createAbortError(): Error {
  const error = new Error('Вызов модели отменён.')
  error.name = 'AbortError'
  return error
}

function waitWithSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise
  if (signal.aborted) return Promise.reject(signal.reason instanceof Error ? signal.reason : createAbortError())
  return new Promise((resolve, reject) => {
    const cleanup = () => signal.removeEventListener('abort', abort)
    const abort = () => {
      cleanup()
      reject(signal.reason instanceof Error ? signal.reason : createAbortError())
    }
    signal.addEventListener('abort', abort, { once: true })
    promise.then((value) => { cleanup(); resolve(value) }, (error) => { cleanup(); reject(error) })
  })
}

export function createAiAdmission(db: Database.Database, config: AdmissionConfig = {}) {
  const now = config.now ?? (() => new Date())
  const userRequestLimit = config.userRequestLimit ?? 1400
  const dailyBudgetMicroRub = config.dailyBudgetMicroRub ?? 100 * MICRO_RUB
  const reserveMicroRub = config.reserveMicroRub ?? 1_000_000
  const maxConcurrent = config.maxConcurrent ?? 3
  const maxQueue = config.maxQueue ?? 16
  const queueTimeoutMs = config.queueTimeoutMs ?? 12_000
  const attemptTimeoutMs = config.attemptTimeoutMs ?? 15_000
  const maxRetries = config.maxRetries ?? 1
  const circuitFailureThreshold = config.circuitFailureThreshold ?? 3
  const circuitOpenMs = config.circuitOpenMs ?? 30_000
  const cacheTtlMs = config.cacheTtlMs ?? 10 * 60_000
  const cacheMaxEntries = config.cacheMaxEntries ?? 500
  const cacheMaxBytes = config.cacheMaxBytes ?? 16 * 1024 * 1024
  const waiters: Waiter[] = []
  const cache = new Map<string, CacheEntry<unknown>>()
  const inflight = new Map<string, Promise<unknown>>()
  const circuits = new Map<string, { failures: number; openUntil: number; probeActive: boolean }>()
  let active = 0
  let cacheBytes = 0
  let cacheHits = 0
  let cacheMisses = 0

  function acquire(signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted) return Promise.reject(createAbortError())
    if (active < maxConcurrent && waiters.length === 0) {
      active++
      return Promise.resolve(() => release())
    }
    if (waiters.length >= maxQueue) return Promise.reject(new LlmError('busy', new Error('queue_full')))
    return new Promise((resolve, reject) => {
      const waiter: Waiter = {
        resolve,
        reject,
        signal,
        timeout: setTimeout(() => removeWaiter(waiter, new LlmError('busy', new Error('queue_timeout'))), queueTimeoutMs),
      }
      if (signal) {
        waiter.abort = () => removeWaiter(waiter, createAbortError())
        signal.addEventListener('abort', waiter.abort, { once: true })
      }
      waiters.push(waiter)
    })
  }

  function removeWaiter(waiter: Waiter, error: Error): void {
    const index = waiters.indexOf(waiter)
    if (index < 0) return
    waiters.splice(index, 1)
    clearTimeout(waiter.timeout)
    if (waiter.abort) waiter.signal?.removeEventListener('abort', waiter.abort)
    waiter.reject(error)
  }

  function release(): void {
    const next = waiters.shift()
    if (!next) {
      active = Math.max(0, active - 1)
      return
    }
    clearTimeout(next.timeout)
    if (next.abort) next.signal?.removeEventListener('abort', next.abort)
    next.resolve(() => release())
  }

  function reserveAttempt(input: { modelId: string; operation: string; amount: number; attempt: number }): { id: string; day: string; amount: number } {
    if (!Number.isSafeInteger(input.amount) || input.amount <= 0) throw new LlmError('failed', new Error('invalid_cost_reserve'))
    const started = now()
    const day = moscowDay(started)
    const id = randomUUID()
    const reserve = db.transaction(() => {
      const staleAt = new Date(started.getTime() - 5 * 60_000).toISOString()
      db.prepare("UPDATE ai_attempts SET cost_quality='estimated', outcome='error', error_code='process_interrupted' WHERE cost_quality='reserved' AND created_at < ?").run(staleAt)
      db.prepare('DELETE FROM ai_attempts WHERE created_at < ?')
        .run(new Date(started.getTime() - 7 * 86_400_000).toISOString())
      const used = db.prepare('SELECT COALESCE(SUM(amount_micro_rub),0) AS amount FROM ai_attempts WHERE day=?').get(day) as { amount: number }
      const amount = Math.max(input.amount, reserveMicroRub)
      if (used.amount + amount > dailyBudgetMicroRub) throw new LlmError('budget', new Error('daily_budget_exhausted'))
      db.prepare('INSERT INTO ai_attempts(id,day,model,operation,attempt,amount_micro_rub,cost_quality,created_at) VALUES(?,?,?,?,?,?,?,?)')
        .run(id, day, input.modelId, input.operation, input.attempt, amount, 'reserved', started.toISOString())
      return amount
    })
    const amount = reserve.immediate() as number
    return { id, day, amount }
  }

  function settleAttempt(input: {
    id: string
    costRub: number | undefined
    reserved: number
    quality: 'estimated' | 'reported'
    outcome: 'success' | 'error'
    inputTokens?: number
    outputTokens?: number
    errorCode?: string
  }): void {
    const amount = input.costRub === undefined ? input.reserved : Math.ceil(input.costRub * MICRO_RUB)
    db.prepare(`UPDATE ai_attempts SET amount_micro_rub=?,cost_quality=?,input_tokens=?,output_tokens=?,outcome=?,error_code=?
      WHERE id=? AND cost_quality='reserved'`)
      .run(amount, input.quality, input.inputTokens ?? null, input.outputTokens ?? null, input.outcome, input.errorCode ?? null, input.id)
  }

  async function execute<T>(input: ExecuteInput<T>): Promise<T> {
    if (!input.modelId || !Number.isSafeInteger(input.estimatedCostMicroRub) || input.estimatedCostMicroRub < 1) {
      throw new LlmError('failed', new Error('unknown_model_price'))
    }
    const circuit = circuits.get(input.modelId) ?? { failures: 0, openUntil: 0, probeActive: false }
    circuits.set(input.modelId, circuit)
    if (circuit.openUntil > now().getTime()) throw new LlmError('unavailable', new Error('model_circuit_open'))
    if (circuit.openUntil !== 0 && circuit.probeActive) throw new LlmError('unavailable', new Error('model_probe_busy'))
    const isProbe = circuit.openUntil !== 0
    if (isProbe) circuit.probeActive = true
    const retries = input.maxRetries ?? maxRetries
    const timeoutMs = input.timeoutMs ?? attemptTimeoutMs
    let lastError: unknown
    try {
      for (let attempt = 0; attempt <= retries; attempt++) {
        if (input.signal?.aborted) throw createAbortError()
        const releaseSlot = await acquire(input.signal)
        let reservation: { id: string; day: string; amount: number } | undefined
        try {
          reservation = reserveAttempt({ modelId: input.modelId, operation: input.operation, amount: input.estimatedCostMicroRub, attempt: attempt + 1 })
          const controller = new AbortController()
          const abortFromCaller = () => controller.abort(input.signal?.reason)
          input.signal?.addEventListener('abort', abortFromCaller, { once: true })
          if (input.signal?.aborted) abortFromCaller()
          let timedOut = false
          const timer = setTimeout(() => {
            timedOut = true
            controller.abort(new Error('model_timeout'))
          }, timeoutMs)
          let rejectOnAbort: (() => void) | undefined
          const aborted = new Promise<never>((_resolve, reject) => {
            rejectOnAbort = () => {
              const error = new Error(timedOut ? 'Модель не ответила вовремя.' : 'Вызов модели отменён.')
              error.name = timedOut ? 'TimeoutError' : 'AbortError'
              reject(error)
            }
            if (controller.signal.aborted) rejectOnAbort()
            else controller.signal.addEventListener('abort', rejectOnAbort, { once: true })
          })
          try {
            const result = await Promise.race([input.run(controller.signal), aborted])
            const reported = reportedCost(result)
            const estimated = reported === undefined ? input.estimateCost?.(result) : undefined
            const usage = result && typeof result === 'object' && 'usage' in result ? (result as { usage?: unknown }).usage : undefined
            const tokenCount = (value: unknown) => value && typeof value === 'object' && 'total' in value && typeof (value as { total?: unknown }).total === 'number'
              ? Math.max(0, Math.round((value as { total: number }).total))
              : undefined
            const typedUsage = usage && typeof usage === 'object' ? usage as { inputTokens?: unknown; outputTokens?: unknown } : undefined
            settleAttempt({ id: reservation.id, costRub: reported ?? estimated, reserved: reservation.amount, quality: reported === undefined ? 'estimated' : 'reported', outcome: 'success', inputTokens: tokenCount(typedUsage?.inputTokens), outputTokens: tokenCount(typedUsage?.outputTokens) })
            circuit.failures = 0
            circuit.openUntil = 0
            circuit.probeActive = false
            return result
          } catch (error) {
            lastError = error
            settleAttempt({ id: reservation.id, costRub: undefined, reserved: reservation.amount, quality: 'estimated', outcome: 'error', errorCode: error instanceof Error ? error.name.slice(0, 80) : 'provider_error' })
            if (isTransient(error)) circuit.failures++
            if (circuit.failures >= circuitFailureThreshold || isProbe) {
              circuit.openUntil = now().getTime() + circuitOpenMs
            }
            const hasRetry = attempt < retries && isTransient(error) && !input.signal?.aborted
            if (!hasRetry) throw error instanceof LlmError ? error : timedOut ? new LlmError('timeout', error) : circuit.openUntil > now().getTime() ? new LlmError('unavailable', error) : new LlmError('failed', error)
          } finally {
            clearTimeout(timer)
            if (rejectOnAbort) controller.signal.removeEventListener('abort', rejectOnAbort)
            input.signal?.removeEventListener('abort', abortFromCaller)
          }
        } finally {
          releaseSlot()
        }
      }
    } finally {
      if (isProbe) circuit.probeActive = false
    }
    throw lastError
  }

  function consumeRequest(userId: string): { allowed: boolean; used: number; limit: number; resetAt: string } {
    const current = now()
    const day = moscowDay(current)
    const result = db.transaction(() => {
      const row = db.prepare('SELECT requests FROM ai_daily_usage WHERE day=? AND user_id=?').get(day, userId) as { requests: number } | undefined
      if ((row?.requests ?? 0) >= userRequestLimit) return { allowed: false, used: row!.requests }
      db.prepare(`INSERT INTO ai_daily_usage(day,user_id,requests) VALUES(?,?,1)
        ON CONFLICT(day,user_id) DO UPDATE SET requests=requests+1`).run(day, userId)
      return { allowed: true, used: (row?.requests ?? 0) + 1 }
    }).immediate()
    return { ...result, limit: userRequestLimit, resetAt: nextMoscowMidnight(current) }
  }

  function budgetStatus() {
    const current = now()
    const day = moscowDay(current)
    const row = db.prepare('SELECT COALESCE(SUM(amount_micro_rub),0) AS amount FROM ai_attempts WHERE day=?').get(day) as { amount: number }
    return {
      day,
      spentMicroRub: row.amount,
      budgetMicroRub: dailyBudgetMicroRub,
      remainingMicroRub: Math.max(0, dailyBudgetMicroRub - row.amount),
      resetAt: nextMoscowMidnight(current),
    }
  }

  function dailyAttempts() {
    const day = moscowDay(now())
    return db.prepare(`SELECT model, operation, outcome, cost_quality AS costQuality, COUNT(*) AS attempts,
      COALESCE(SUM(amount_micro_rub),0) AS amountMicroRub, COALESCE(SUM(input_tokens),0) AS inputTokens,
      COALESCE(SUM(output_tokens),0) AS outputTokens FROM ai_attempts WHERE day=?
      GROUP BY model, operation, outcome, cost_quality ORDER BY model, operation, outcome, cost_quality`).all(day) as Array<{
        model: string; operation: string; outcome: string; costQuality: string; attempts: number; amountMicroRub: number; inputTokens: number; outputTokens: number
      }>
  }

  async function getOrLoad<T>(key: string, loader: () => Promise<T>, signal?: AbortSignal): Promise<{ value: T; hit: boolean }> {
    if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : createAbortError()
    const timestamp = now().getTime()
    const cached = cache.get(key)
    if (cached && cached.expiresAt > timestamp) {
      cache.delete(key)
      cache.set(key, cached)
      cacheHits++
      return { value: structuredClone(cached.value as T), hit: true }
    }
    if (cached) {
      cacheBytes -= cached.size
      cache.delete(key)
    }
    const pending = inflight.get(key)
    if (pending) {
      cacheHits++
      return { value: structuredClone(await waitWithSignal(pending as Promise<T>, signal)), hit: true }
    }
    cacheMisses++
    let request: Promise<T>
    request = Promise.resolve().then(loader).then((value) => {
      const serialized = JSON.stringify(value)
      const size = Buffer.byteLength(serialized)
      if (size <= cacheMaxBytes) {
        while (cache.size >= cacheMaxEntries || cacheBytes + size > cacheMaxBytes) {
          const oldest = cache.keys().next().value as string | undefined
          if (oldest === undefined) break
          cacheBytes -= cache.get(oldest)!.size
          cache.delete(oldest)
        }
        cache.set(key, { value: structuredClone(value), size, expiresAt: timestamp + cacheTtlMs })
        cacheBytes += size
      }
      return value
    }).finally(() => {
      if (inflight.get(key) === request) inflight.delete(key)
    })
    inflight.set(key, request)
    return { value: await waitWithSignal(request, signal), hit: false }
  }

  function status() {
    return { active, pending: waiters.length, cacheEntries: cache.size, cacheBytes, cacheHits, cacheMisses }
  }

  return { consumeRequest, execute, getOrLoad, status, budgetStatus, dailyAttempts }
}
