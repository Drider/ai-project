import { randomUUID } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import type { AssistantRunner } from './runner.ts'
import type { InventoryIndexer } from '../rag/indexer.ts'
import { createAssistantFixture } from '../testing/assistant-fixtures.ts'
import { createAssistantWorker } from './worker.ts'

describe('assistant worker', () => {
  it('claims queued turns, then advances the indexer in a separate tick', async () => {
    const fixture = createAssistantFixture()
    const conversation = fixture.repository.createConversation()
    const queued = fixture.repository.enqueueMessage(conversation.id, { clientRequestId: randomUUID(), text: 'Найди вещь' })
    if (queued.kind !== 'accepted') throw new Error('test_setup_failed')
    const runner: AssistantRunner = { run: vi.fn(async (turnId) => fixture.repository.finishTurn(turnId, 'completed')) }
    const indexer: InventoryIndexer = { recover: vi.fn(() => 0), tick: vi.fn(async () => true) }
    const worker = createAssistantWorker({ repository: fixture.repository, runner, indexer })
    await expect(worker.tick(new AbortController().signal)).resolves.toBe(true)
    expect(runner.run).toHaveBeenCalledWith(queued.turn.id, expect.any(AbortSignal))
    expect(fixture.repository.getTurn(queued.turn.id)?.status).toBe('completed')
    await expect(worker.tick(new AbortController().signal)).resolves.toBe(true)
    expect(indexer.tick).toHaveBeenCalledTimes(1)
    fixture.close()
  })

  it('prevents overlapping work and aborts active work before stop resolves', async () => {
    const fixture = createAssistantFixture()
    const conversation = fixture.repository.createConversation()
    fixture.repository.enqueueMessage(conversation.id, { clientRequestId: randomUUID(), text: 'Запрос' })
    let release!: () => void
    let capturedSignal: AbortSignal | undefined
    const runner: AssistantRunner = { run: vi.fn((_turnId, signal) => { capturedSignal = signal; return new Promise<void>((resolve) => { release = resolve }) }) }
    const indexer: InventoryIndexer = { recover: vi.fn(() => 0), tick: vi.fn(async () => false) }
    const worker = createAssistantWorker({ repository: fixture.repository, runner, indexer })
    const controller = new AbortController()
    const first = worker.tick(controller.signal)
    await vi.waitFor(() => expect(release).toBeTypeOf('function'))
    await expect(worker.tick(controller.signal)).resolves.toBe(false)
    controller.abort()
    release()
    await first
    expect(capturedSignal?.aborted).toBe(true)
    fixture.close()
  })

  it('recovers interrupted turns before starting its polling loop and awaits shutdown', async () => {
    const fixture = createAssistantFixture()
    const conversation = fixture.repository.createConversation()
    fixture.repository.enqueueMessage(conversation.id, { clientRequestId: randomUUID(), text: 'Ждёт' })
    const recover = vi.spyOn(fixture.repository, 'recoverInterruptedTurns')
    const runner: AssistantRunner = { run: vi.fn(async (_turnId, signal) => { await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true })) }) }
    const indexer: InventoryIndexer = { recover: vi.fn(() => 0), tick: vi.fn(async () => false) }
    const worker = createAssistantWorker({ repository: fixture.repository, runner, indexer, pollMs: 1_000 })
    worker.start()
    await vi.waitFor(() => expect(runner.run).toHaveBeenCalledTimes(1))
    await worker.stop()
    expect(recover).toHaveBeenCalledTimes(1)
    expect(indexer.recover).toHaveBeenCalledTimes(1)
    fixture.close()
  })
})
