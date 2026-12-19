import type { AssistantRepository } from './repository.ts'
import type { AssistantRunner } from './runner.ts'
import type { InventoryIndexer } from '../rag/indexer.ts'

export interface AssistantWorker {
  start(): void
  stop(): Promise<void>
  tick(signal: AbortSignal): Promise<boolean>
}

export function createAssistantWorker(options: {
  repository: AssistantRepository
  runner: AssistantRunner
  indexer: InventoryIndexer
  pollMs?: number
}): AssistantWorker {
  const pollMs = Math.max(50, Math.min(options.pollMs ?? 250, 30_000))
  let stopping = false
  let controller: AbortController | null = null
  let loop: Promise<void> | null = null
  let ticking = false
  let queueExpiryTimer: ReturnType<typeof setInterval> | null = null

  function delay(signal: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      const finish = () => { clearTimeout(timeout); signal.removeEventListener('abort', finish); resolve() }
      const timeout = setTimeout(finish, pollMs)
      signal.addEventListener('abort', finish, { once: true })
      if (signal.aborted) finish()
    })
  }

  async function tick(signal: AbortSignal): Promise<boolean> {
    if (ticking) return false
    ticking = true
    try {
      const turn = options.repository.claimTurn()
      if (turn) {
        await options.runner.run(turn.id, signal)
        return true
      }
      return await options.indexer.tick(signal)
    } finally { ticking = false }
  }

  return {
    tick,
    start() {
      if (loop) return
      stopping = false
      options.repository.recoverInterruptedTurns()
      options.indexer.recover()
      queueExpiryTimer = setInterval(() => {
        try { options.repository.expireQueuedTurns() } catch { console.error('assistant_queue_expiry_failed') }
      }, 1_000)
      controller = new AbortController()
      const signal = controller.signal
      loop = (async () => {
        while (!stopping && !signal.aborted) {
          let worked = false
          try { worked = await tick(signal) }
          catch {
            if (!signal.aborted) console.error('assistant_worker_tick_failed')
          }
          if (!worked && !stopping && !signal.aborted) await delay(signal)
        }
      })().finally(() => { loop = null; controller = null })
    },
    async stop() {
      stopping = true
      if (queueExpiryTimer) clearInterval(queueExpiryTimer)
      queueExpiryTimer = null
      controller?.abort(new Error('worker_shutdown'))
      await loop
    },
  }
}
