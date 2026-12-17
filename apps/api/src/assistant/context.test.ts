import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import type { AssistantEvent } from '@gde/contracts'
import { buildModelContext, modelContextLimits } from './context.ts'

const event = (part: AssistantEvent['part'], sequence = 1): AssistantEvent => ({ id: randomUUID(), sequence, conversationId: randomUUID(), turnId: randomUUID(), createdAt: new Date().toISOString(), part })

describe('assistant model context', () => {
  it('reconstructs paired calls and results while keeping reference IDs intact', () => {
    const callId = randomUUID()
    const result = { status: 'ok' as const, data: { hits: [{ reference: { entity: 'item' as const, entityId: 81, placeId: 12, match: 'direct' as const }, entity: { name: 'Шестерня' }, excerpt: 'Шестерня', photoIds: [] }] } }
    const history = { completedTurns: [[event({ type: 'user_message', text: 'Найди шестерню' }, 1), event({ type: 'tool_call', toolCallId: callId, name: 'search_inventory', input: { query: 'шестерня' } }, 2), event({ type: 'tool_result', toolCallId: callId, outcome: result }, 3)]], currentUserText: 'Где она лежит?', currentAction: null }
    expect(buildModelContext(history)).toEqual([
      { role: 'user', text: 'Найди шестерню' },
      { role: 'calls', calls: [{ id: callId, name: 'search_inventory', input: { query: 'шестерня' } }] },
      { role: 'results', results: [{ id: callId, name: 'search_inventory', output: result }] },
      { role: 'user', text: 'Где она лежит?' },
    ])
  })

  it('keeps the latest request and compacts oversized tool data with explicit IDs', () => {
    const callId = randomUUID()
    const large = { status: 'ok' as const, data: { hits: [{ reference: { entity: 'item' as const, entityId: 98765, placeId: 4321, match: 'possible' as const }, excerpt: 'x'.repeat(12_000) }] } }
    const turn = [event({ type: 'tool_call', toolCallId: callId, name: 'search_inventory', input: { query: 'предмет' } }), event({ type: 'tool_result', toolCallId: callId, outcome: large }, 2)]
    const context = buildModelContext({ completedTurns: Array.from({ length: 14 }, (_, i) => [event({ type: 'user_message', text: `старый запрос ${i}` }), ...turn]), currentUserText: 'Самый новый запрос', currentAction: null })
    const serialized = JSON.stringify(context)
    expect(context.at(-1)).toEqual({ role: 'user', text: 'Самый новый запрос' })
    expect(serialized).toContain('98765')
    expect(serialized).toContain('4321')
    expect(serialized).toContain('incomplete')
    expect(context.length).toBeLessThan(14 * 3)
    expect(serialized.length).toBeLessThan(modelContextLimits.maxChars)
    expect(modelContextLimits.maxChars).toBe(48_000)
  })

  it('preserves a completed action receipt for the next turn', () => {
    const history = { completedTurns: [], currentUserText: 'Что произошло?', currentAction: { id: randomUUID(), conversationId: randomUUID(), type: 'create_place' as const, status: 'committed' as const, createdAt: new Date().toISOString(), expiresAt: new Date().toISOString(), preview: { operation: 'create_place', name: 'Стеллаж', location: 'гараж', hint: null }, receipt: { operation: 'create_place', affectedEntities: [{ entity: 'place', id: 33 }], after: { id: 33 } } } }
    const context = JSON.stringify(buildModelContext(history))
    expect(context).toContain('committed')
    expect(context).toContain('Стеллаж')
    expect(context).toContain('33')
  })
})
