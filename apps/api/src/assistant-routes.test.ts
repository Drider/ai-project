import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { createActionService } from './assistant/actions.ts'
import { createAssistantFixture } from './testing/assistant-fixtures.ts'
import { createTestApp } from './testing.ts'

const token = 'route-test-token-123456789012345678901234'
const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }
const fixture = createAssistantFixture()
const actions = createActionService({ db: fixture.db, inventory: fixture.inventory, repository: fixture.repository, clock: { now: () => new Date().toISOString() } })
const app = createTestApp({ token, store: fixture.store, assistant: { enabled: true, repository: fixture.repository, actions } })

describe('assistant HTTP routes', () => {
  it('requires the bearer token for every assistant endpoint and keeps CORS enabled', async () => {
    const conversationId = randomUUID()
    const actionId = randomUUID()
    const paths = [
      ['GET', '/api/assistant/status'],
      ['POST', '/api/assistant/conversations'], ['GET', '/api/assistant/conversations'],
      ['GET', `/api/assistant/conversations/${conversationId}`],
      ['POST', `/api/assistant/conversations/${conversationId}/messages`],
      ['POST', `/api/assistant/conversations/${conversationId}/photo-messages`],
      ['POST', `/api/assistant/conversations/${conversationId}/turns/${randomUUID()}/photo-selection`],
      ['GET', `/api/assistant/conversations/${conversationId}/turns/${randomUUID()}`],
      ['GET', `/api/assistant/conversations/${conversationId}/actions/${actionId}`],
      ['POST', `/api/assistant/conversations/${conversationId}/actions/${actionId}/decision`],
    ] as const
    for (const [method, path] of paths) {
      const response = await app.request(path, { method, headers: { Origin: 'https://localhost', 'Content-Type': 'application/json' }, body: method === 'POST' ? '{}' : undefined })
      expect(response.status, `${method} ${path}`).toBe(401)
      expect(response.headers.get('access-control-allow-origin')).toBe('https://localhost')
      const wrongToken = await app.request(path, { method, headers: { Authorization: 'Bearer invalid-token-value-that-is-long-enough', 'Content-Type': 'application/json' }, body: method === 'POST' ? '{}' : undefined })
      expect(wrongToken.status, `wrong token: ${method} ${path}`).toBe(401)
    }
  })

  it('creates, lists, reads, and enqueues promptly with idempotent replay', async () => {
    const created = await app.request('/api/assistant/conversations', { method: 'POST', headers })
    expect(created.status).toBe(201)
    const conversation = await created.json() as { id: string }
    const listed = await app.request('/api/assistant/conversations?limit=1', { headers })
    expect(listed.status).toBe(200)
    expect((await listed.json()).items.some((item: { id: string }) => item.id === conversation.id)).toBe(true)
    expect((await app.request(`/api/assistant/conversations/${conversation.id}`, { headers })).status).toBe(200)

    const message = { clientRequestId: randomUUID(), text: 'Найди шестерню' }
    const first = await app.request(`/api/assistant/conversations/${conversation.id}/messages`, { method: 'POST', headers, body: JSON.stringify(message) })
    expect(first.status).toBe(202)
    const firstTurn = await first.json()
    expect(firstTurn.status).toBe('queued')
    const replay = await app.request(`/api/assistant/conversations/${conversation.id}/messages`, { method: 'POST', headers, body: JSON.stringify(message) })
    expect(replay.status).toBe(200)
    expect(await replay.json()).toMatchObject({ id: firstTurn.id })
    const conflict = await app.request(`/api/assistant/conversations/${conversation.id}/messages`, { method: 'POST', headers, body: JSON.stringify({ ...message, text: 'другое' }) })
    expect(conflict.status).toBe(409)
    fixture.repository.claimTurn()
    fixture.repository.finishTurn(firstTurn.id, 'completed')
  })

  it('rejects malformed queries and bodies and hides cross-conversation resources', async () => {
    const conversation = fixture.repository.createConversation()
    const otherConversation = fixture.repository.createConversation()
    expect((await app.request('/api/assistant/conversations?limit=1000', { headers })).status).toBe(400)
    expect((await app.request(`/api/assistant/conversations/${conversation.id}?cursor=x&afterSequence=1`, { headers })).status).toBe(400)
    expect((await app.request(`/api/assistant/conversations/${conversation.id}/messages`, { method: 'POST', headers, body: '{bad' })).status).toBe(400)
    expect((await app.request(`/api/assistant/conversations/not-a-uuid`, { headers })).status).toBe(404)

    const accepted = fixture.repository.enqueueMessage(conversation.id, { clientRequestId: randomUUID(), text: 'Создай место' })
    if (accepted.kind !== 'accepted') throw new Error('test_setup_failed')
    fixture.repository.claimTurn()
    const callId = randomUUID()
    fixture.repository.appendEvents(accepted.turn.id, [{ type: 'tool_call', toolCallId: callId, name: 'create_place', input: { name: 'Полка', location: 'комната', hint: null } }])
    const action = actions.prepare(conversation.id, accepted.turn.id, callId, { type: 'create_place', input: { name: 'Полка', location: 'комната', hint: null } })
    expect(await (await app.request(`/api/assistant/conversations/${conversation.id}/turns/${accepted.turn.id}`, { headers })).json()).toMatchObject({ status: 'awaiting_confirmation' })
    expect(await (await app.request(`/api/assistant/conversations/${conversation.id}/actions/${action.id}`, { headers })).json()).toMatchObject({ status: 'pending' })
    expect((await app.request(`/api/assistant/conversations/${otherConversation.id}/actions/${action.id}`, { headers })).status).toBe(404)
    expect((await app.request(`/api/assistant/conversations/${otherConversation.id}/turns/${accepted.turn.id}`, { headers })).status).toBe(404)
    const malformedDecision = await app.request(`/api/assistant/conversations/${conversation.id}/actions/${action.id}/decision`, { method: 'POST', headers, body: JSON.stringify({ decision: 'confirm', sql: 'DELETE' }) })
    expect(malformedDecision.status).toBe(400)
    const decision = await app.request(`/api/assistant/conversations/${conversation.id}/actions/${action.id}/decision`, { method: 'POST', headers, body: JSON.stringify({ decision: 'confirm' }) })
    expect(decision.status).toBe(200)
    expect(await decision.json()).toMatchObject({ status: 'committed', receipt: { operation: 'create_place' } })
  })

  it('returns disabled without running the assistant when the feature flag is off', async () => {
    const disabledApp = createTestApp({ token, assistant: { enabled: false } })
    const response = await disabledApp.request('/api/assistant/conversations', { method: 'POST', headers })
    expect(response.status).toBe(503)
    expect(await response.json()).toMatchObject({ error: 'assistant_disabled' })
    expect(await (await disabledApp.request('/api/assistant/status', { headers })).json()).toEqual({ enabled: false })
  })
})
