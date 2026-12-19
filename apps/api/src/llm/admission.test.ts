import { describe, expect, it } from 'vitest'
import { createAiAdmission } from './admission.ts'
import { openDatabase } from '../db.ts'

function makeAdmission(overrides: Record<string, unknown> = {}) {
  const db = openDatabase(':memory:')
  let now = new Date('2026-12-19T10:00:00.000Z')
  const admission = createAiAdmission(db, { now: () => now, userRequestLimit: 2, dailyBudgetMicroRub: 2_000_000, reserveMicroRub: 1_000_000, maxConcurrent: 2, maxQueue: 4, queueTimeoutMs: 200, attemptTimeoutMs: 100, maxRetries: 1, circuitFailureThreshold: 3, circuitOpenMs: 500, ...overrides })
  return { db, admission, setNow(value: string) { now = new Date(value) } }
}

describe('AI admission control', () => {
  it('shares one Moscow-day request quota across Web and Android identities', () => {
    const { db, admission, setNow } = makeAdmission()
    expect(admission.consumeRequest('owner').allowed).toBe(true)
    expect(admission.consumeRequest('owner').allowed).toBe(true)
    expect(admission.consumeRequest('owner')).toMatchObject({ allowed: false })
    setNow('2026-12-19T21:05:00.000Z')
    expect(admission.consumeRequest('owner').allowed).toBe(true)
    db.close()
  })

  it('atomically reserves the daily budget under simultaneous requests', async () => {
    const { db, admission } = makeAdmission({ maxConcurrent: 4 })
    const results = await Promise.allSettled(Array.from({ length: 4 }, () => admission.execute({ operation: 'ask', modelId: 'test', estimatedCostMicroRub: 1_000_000, run: async () => ({}) })))
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(2)
    expect(results.filter((result) => result.status === 'rejected')).toHaveLength(2)
    expect(db.prepare('SELECT SUM(amount_micro_rub) amount FROM ai_attempts').get()).toEqual({ amount: 2_000_000 })
    db.close()
  })

  it('coalesces repeated cache misses and expires completed values', async () => {
    const { db, admission, setNow } = makeAdmission({ cacheTtlMs: 100, cacheMaxEntries: 4, cacheMaxBytes: 1024 })
    let loads = 0
    const loader = async () => { loads++; await new Promise((resolve) => setTimeout(resolve, 10)); return { matches: [1] } }
    const results = await Promise.all(Array.from({ length: 10 }, () => admission.getOrLoad('ask:key', loader)))
    expect(loads).toBe(1)
    expect(results.every(({ value }) => value.matches[0] === 1)).toBe(true)
    setNow('2026-12-19T10:00:00.101Z')
    const fresh = await admission.getOrLoad('ask:key', loader)
    expect(fresh.hit).toBe(false)
    expect(loads).toBe(2)
    db.close()
  })

  it('lets a coalesced request stop waiting at its own deadline', async () => {
    const { db, admission } = makeAdmission()
    let loads = 0
    let finishLoad: ((value: { matches: number[] }) => void) | undefined
    const loader = () => {
      loads++
      return new Promise<{ matches: number[] }>((resolve) => { finishLoad = resolve })
    }
    const leader = admission.getOrLoad('ask:shared', loader)
    const controller = new AbortController()
    const deadline = new Error('request deadline exceeded')
    deadline.name = 'TimeoutError'
    const follower = admission.getOrLoad('ask:shared', loader, controller.signal)
    controller.abort(deadline)

    await expect(follower).rejects.toMatchObject({ name: 'TimeoutError' })
    finishLoad?.({ matches: [1] })
    await expect(leader).resolves.toMatchObject({ value: { matches: [1] } })
    expect(loads).toBe(1)
    db.close()
  })

  it('aborts timed out calls and retries one transient failure', async () => {
    const { db, admission } = makeAdmission({ attemptTimeoutMs: 25, maxRetries: 1, dailyBudgetMicroRub: 10_000_000 })
    let calls = 0
    const answer = await admission.execute({ operation: 'ask', modelId: 'test', estimatedCostMicroRub: 1, run: async () => {
      calls++
      if (calls === 1) { const error = new Error('server error') as Error & { statusCode: number }; error.statusCode = 503; throw error }
      return 'ok'
    } })
    expect(answer).toBe('ok')
    expect(calls).toBe(2)
    let signal: AbortSignal | undefined
    await expect(admission.execute({ operation: 'ask', modelId: 'test', estimatedCostMicroRub: 1, run: (value) => { signal = value; return new Promise(() => {}) } })).rejects.toMatchObject({ kind: 'timeout' })
    expect(signal?.aborted).toBe(true)
    db.close()
  })

  it('opens a circuit after consecutive provider errors and admits one probe later', async () => {
    const { db, admission } = makeAdmission({ maxRetries: 0, dailyBudgetMicroRub: 10_000_000, circuitFailureThreshold: 3, circuitOpenMs: 500 })
    const fails = () => admission.execute({ operation: 'ask', modelId: 'test', estimatedCostMicroRub: 1, run: async () => { const error = new Error('offline') as Error & { statusCode: number }; error.statusCode = 503; throw error } })
    await Promise.allSettled([fails(), fails(), fails()])
    await expect(admission.execute({ operation: 'ask', modelId: 'test', estimatedCostMicroRub: 1, run: async () => 'no' })).rejects.toMatchObject({ kind: 'unavailable' })
    db.close()
  })

  it('rejects a full queue immediately and expires a waiter that exceeds its wait deadline', async () => {
    const { db, admission } = makeAdmission({ maxConcurrent: 1, maxQueue: 1, queueTimeoutMs: 20, attemptTimeoutMs: 200, maxRetries: 0, dailyBudgetMicroRub: 10_000_000, reserveMicroRub: 1 })
    let releaseFirst: () => void = () => {}
    const held = new Promise<void>((resolve) => { releaseFirst = resolve })
    const first = admission.execute({ operation: 'ask', modelId: 'test', estimatedCostMicroRub: 1, run: async () => { await held; return 'ok' } })
    await new Promise((resolve) => setTimeout(resolve, 5))
    const queued = admission.execute({ operation: 'ask', modelId: 'test', estimatedCostMicroRub: 1, run: async () => 'queued' })
    await expect(admission.execute({ operation: 'ask', modelId: 'test', estimatedCostMicroRub: 1, run: async () => 'overflow' })).rejects.toMatchObject({ kind: 'busy' })
    await expect(queued).rejects.toMatchObject({ kind: 'busy' })
    expect(admission.status()).toMatchObject({ active: 1, pending: 0 })
    releaseFirst()
    await expect(first).resolves.toBe('ok')
    db.close()
  })
})
