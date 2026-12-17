import type { EmbeddingClient } from '../llm/embeddings.ts'
import type { RagIndexStore } from './index-store.ts'

export interface IndexerClock { now(): string }
export interface InventoryIndexer {
  tick(signal: AbortSignal): Promise<boolean>
  recover(): number
}

export function createIndexer(options: { index: RagIndexStore; embeddings: EmbeddingClient; clock: IndexerClock; timeoutMs?: number }): InventoryIndexer {
  return {
    recover() { return options.index.recoverJobs() },
    async tick(signal) {
      const job = options.index.claimJob(options.clock.now())
      if (!job) return false
      const requestController = new AbortController()
      let rejectCallerAbort: (reason: Error) => void = () => undefined
      const callerAborted = new Promise<never>((_resolve, reject) => { rejectCallerAbort = reject })
      const abortFromCaller = () => {
        requestController.abort(signal.reason)
        const error = new Error('aborted')
        error.name = 'AbortError'
        rejectCallerAbort(error)
      }
      signal.addEventListener('abort', abortFromCaller, { once: true })
      if (signal.aborted) abortFromCaller()
      let timeoutId: ReturnType<typeof setTimeout> | undefined
      let timedOut = false
      try {
        const timeout = new Promise<never>((_resolve, reject) => {
          timeoutId = setTimeout(() => {
            timedOut = true
            requestController.abort(new Error('embedding_timeout'))
            reject(new Error('embedding_timeout'))
          }, options.timeoutMs ?? 20_000)
        })
        const result = await Promise.race([
          options.embeddings.embed([job.text], requestController.signal, job.modelId),
          timeout,
          callerAborted,
        ])
        const [vector] = result
        if (!vector) throw new Error('embedding_missing')
        options.index.completeJob(job, vector)
      } catch (error) {
        const code = timedOut ? 'timeout' : error instanceof Error && error.name === 'AbortError' ? 'aborted' : 'embedding_failed'
        options.index.failJob(job, code, options.clock.now())
        if (signal.aborted) throw error
      } finally {
        if (timeoutId !== undefined) clearTimeout(timeoutId)
        signal.removeEventListener('abort', abortFromCaller)
      }
      return true
    },
  }
}
