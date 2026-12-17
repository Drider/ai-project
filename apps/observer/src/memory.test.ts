import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { afterEach, describe, expect, it } from 'vitest'
import { buildContext, createObserverMemory, readContextSettings, type TaskState } from './memory.ts'

const dirs: string[] = []
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })
function memory() {
  const dir = mkdtempSync(join(tmpdir(), 'observer-memory-'))
  dirs.push(dir)
  return createObserverMemory(join(dir, 'memory.sqlite'))
}

describe('observer server memory', () => {
  it('persists ordered messages, deduplicates Telegram updates and restores task state', () => {
    const store = memory()
    store.appendMessage({ conversationId: 'owner-chat', taskId: 'task-1', updateId: 'upd-1', role: 'user', content: 'Проверь API' })
    store.appendMessage({ conversationId: 'owner-chat', taskId: 'task-1', updateId: 'upd-1', role: 'user', content: 'duplicate' })
    const state: TaskState = { goal: 'Проверить API', phase: 'investigating', openQuestions: [] }
    expect(store.saveTaskState('task-1', 'owner-chat', 0, state)).toBe(true)
    store.close()

    const reopened = createObserverMemory(join(dirs[0]!, 'memory.sqlite'))
    expect(reopened.recent('owner-chat')).toHaveLength(1)
    expect(reopened.taskState('task-1')?.state.goal).toBe('Проверить API')
    reopened.close()
  })

  it('uses optimistic versions so late summaries cannot overwrite current state', () => {
    const store = memory()
    const sequence = store.appendMessage({ conversationId: 'c', taskId: 't', role: 'user', content: 'Первый запрос' })
    expect(store.saveSummary('t', 0, sequence, 'Исходная сводка')).toBe(true)
    store.appendMessage({ conversationId: 'c', taskId: 't', role: 'user', content: 'Измени период на неделю' })
    expect(store.saveSummary('t', 0, sequence, 'Поздний старый результат')).toBe(false)
    expect(store.summary('t')?.content).toBe('Исходная сводка')
    store.close()
  })

  it('returns the oldest unsummarized prefix in sequence order', () => {
    const store = memory()
    for (let i = 0; i < 60; i++) store.appendMessage({ conversationId: 'c', taskId: 't', role: 'user', content: String(i) })
    expect(store.after('c', 0, 60, 50).map((message) => message.sequence)).toEqual(Array.from({ length: 50 }, (_, index) => index + 1))
    store.close()
  })

  it('redacts secrets and keeps verified facts linked to their source', () => {
    const store = memory()
    store.appendMessage({ conversationId: 'c', taskId: 't', role: 'user', content: 'Authorization: "Bearer abc-secret"' })
    store.addFact('t', 'Ошибок 3', 'trace:abc', new Date().toISOString(), null, true)
    expect(store.recent('c')[0]?.content).not.toContain('abc-secret')
    expect(store.facts('t')[0]).toMatchObject({ sourceRef: 'trace:abc', verified: true })
    store.close()
  })

  it('prunes old completed task state while retaining active work and its confirmation reference',()=>{
    const dir=mkdtempSync(join(tmpdir(),'observer-memory-retention-'));dirs.push(dir)
    const path=join(dir,'memory.sqlite')
    const store=createObserverMemory(path)
    const old='2026-10-01T00:00:00.000Z'
    store.appendMessage({conversationId:'c',taskId:'completed',role:'user',content:'Старая задача',createdAt:old})
    store.appendMessage({conversationId:'c',taskId:'active',role:'user',content:'Измени конфиг',createdAt:old})
    store.saveTaskState('completed','c',0,{goal:'Старая задача',phase:'answered',openQuestions:[]})
    store.saveTaskState('active','c',0,{goal:'Измени конфиг',phase:'running',openQuestions:[],activeChangeId:'change-1',activeJobId:'job-1'})
    const db=new Database(path)
    db.prepare('UPDATE observer_task_state SET updated_at=?').run(old)
    db.close()
    store.prune(Date.parse('2026-12-18T00:00:00.000Z'))
    expect(store.taskState('completed')).toBeNull()
    expect(store.taskState('active')?.state).toMatchObject({activeChangeId:'change-1',activeJobId:'job-1',phase:'running'})
    expect(store.recent('c')).toHaveLength(0)
    store.close()
  })

  it('budgets tokens across instructions, state, history, tools and output reserve', () => {
    const history = Array.from({ length: 14 }, (_, index) => ({ sequence: index + 1, role: 'user' as const, content: 'подробное сообщение '.repeat(400), createdAt: new Date().toISOString(), taskId: 't' }))
    const result = buildContext({ system: 'Правила агента', state: { goal: 'Диагностика', phase: 'active', openQuestions: [] }, history, userMessage: 'Проверь сейчас', tools: [{ name: 'tool' }], contextTokens: 65536 })
    expect(result.countingMethod).toBe('conservative_utf8_estimate')
    expect(result.estimatedInputTokens).toBeLessThanOrEqual(result.inputBudget)
    expect(result.messages.filter((message) => message.role === 'user').length).toBeLessThanOrEqual(13)
    expect(result.droppedHistoryMessages).toBeGreaterThanOrEqual(2)
  })

  it('fails closed when required state cannot fit the configured context', () => {
    expect(() => buildContext({ system: 'Очень много'.repeat(1000), history: [], userMessage: 'Вопрос', tools: [], contextTokens: 8192, outputTokens: 4096 })).toThrow('observer_context_fixed_content_exceeds_budget')
  })

  it('validates model window, output reserve, and recent-message configuration', () => {
    expect(readContextSettings({ OBSERVER_CONTEXT_TOKENS: '65536', OBSERVER_OUTPUT_TOKENS: '4096', OBSERVER_RECENT_MESSAGES: '12' } as NodeJS.ProcessEnv)).toEqual({ contextTokens: 65536, outputTokens: 4096, recentMessages: 12 })
    expect(() => readContextSettings({ OBSERVER_CONTEXT_TOKENS: '65536x' } as NodeJS.ProcessEnv)).toThrow('invalid_observer_context_tokens')
    expect(() => readContextSettings({ OBSERVER_CONTEXT_TOKENS: '8192', OBSERVER_OUTPUT_TOKENS: '8192' } as NodeJS.ProcessEnv)).toThrow('observer_context_has_no_input_budget')
  })
})
