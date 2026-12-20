import { randomUUID } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import { createActionService } from '../../../apps/api/src/assistant/actions.ts'
import { createAssistantFixture } from '../../../apps/api/src/testing/assistant-fixtures.ts'
import { createTestApp } from '@gde/api/testing'
import { ApiRequestError, createApiClient } from './index.ts'

const token = 'client-assistant-token-123456789012345'
function appFetch(app: ReturnType<typeof createTestApp>): typeof fetch {
  return (input, init) => Promise.resolve(input instanceof Request ? app.request(input, init) : app.request(String(input), init))
}

describe('shared assistant API client', () => {
  it('lets web enqueue and mobile confirm, then both clients read one receipt', async () => {
    const fixture = createAssistantFixture()
    const actions = createActionService({ db: fixture.db, inventory: fixture.inventory, repository: fixture.repository, clock: { now: () => new Date().toISOString() } })
    const app = createTestApp({ token, store: fixture.store, assistant: { enabled: true, repository: fixture.repository, actions } })
    const web = createApiClient({ baseUrl: '', getToken: () => token, onUnauthorized: vi.fn(), fetch: appFetch(app) })
    const mobile = createApiClient({ baseUrl: '', getToken: () => token, onUnauthorized: vi.fn(), fetch: appFetch(app) })
    const conversation = await web.createConversation()
    const turn = await web.sendMessage(conversation.id, { clientRequestId: randomUUID(), text: 'Создай место хранения' })
    expect(turn.status).toBe('queued')
    fixture.repository.claimTurn()
    const callId = randomUUID()
    fixture.repository.appendEvents(turn.id, [{ type: 'tool_call', toolCallId: callId, name: 'create_place', input: { name: 'Стеллаж', location: 'гараж', hint: null } }])
    const proposal = actions.prepare(conversation.id, turn.id, callId, { type: 'create_place', input: { name: 'Стеллаж', location: 'гараж', hint: null } })

    const mobilePage = await mobile.getConversation(conversation.id)
    expect(mobilePage.pendingAction?.id).toBe(proposal.id)
    const mobileDecision = await mobile.decideAction(conversation.id, proposal.id, 'confirm')
    expect(mobileDecision.status).toBe('committed')
    expect((await web.getAction(conversation.id, proposal.id)).receipt).toEqual(mobileDecision.receipt)
    expect((await web.getConversation(conversation.id)).events.filter(({ part }) => part.type === 'action' && part.state?.status === 'committed')).toHaveLength(1)
    fixture.close()
  })

  it('keeps bearer authorization behavior for assistant calls', async () => {
    const app = createTestApp({ token })
    const onUnauthorized = vi.fn()
    const client = createApiClient({ baseUrl: '', getToken: () => 'wrong-token', onUnauthorized, fetch: appFetch(app) })
    await expect(client.listConversations()).rejects.toMatchObject({ code: 'unauthorized' })
    expect(onUnauthorized).toHaveBeenCalledOnce()
  })

  it('validates assistant JSON responses before exposing them', async () => {
    const client = createApiClient({ baseUrl: 'https://api.invalid', getToken: () => token, onUnauthorized: vi.fn(), fetch: async () => new Response(JSON.stringify({ items: 'not-an-array' }), { status: 200 }) })
    await expect(client.listConversations()).rejects.toBeInstanceOf(ApiRequestError)
    await expect(client.listConversations()).rejects.toMatchObject({ code: 'internal' })
  })

  it('sends multipart photo messages and queues a candidate choice against its source turn', async () => {
    const conversationId = randomUUID()
    const sourceTurnId = randomUUID()
    const photo = new Blob(['frame'], { type: 'image/jpeg' })
    const turn = { id: randomUUID(), conversationId, status: 'queued', activity: null }
    const requests: Array<{ url: string; method: string; form?: FormData; body?: string }> = []
    const client = createApiClient({ baseUrl: '', getToken: () => token, onUnauthorized: vi.fn(), fetch: async (input, init) => {
      const url = input instanceof Request ? input.url : String(input)
      const method = init?.method ?? 'GET'
      if (init?.body instanceof FormData) requests.push({ url, method, form: init.body })
      else if (typeof init?.body === 'string') requests.push({ url, method, body: init.body })
      return new Response(JSON.stringify(turn), { status: 202 })
    } })
    await client.sendPhotoMessage(conversationId, { clientRequestId: randomUUID(), text: 'Где такой приёмник?', photos: [photo] })
    const selection = { clientRequestId: randomUUID(), candidateId: randomUUID() }
    await client.selectAssistantPhotoCandidate(conversationId, sourceTurnId, selection)
    expect(requests[0]?.url).toContain(`/api/assistant/conversations/${conversationId}/photo-messages`)
    expect(requests[0]?.form?.get('text')).toBe('Где такой приёмник?')
    expect(requests[0]?.form?.getAll('photos')).toHaveLength(1)
    expect(requests[1]?.url).toContain(`/turns/${sourceTurnId}/photo-selection`)
    expect(JSON.parse(requests[1]?.body ?? '{}')).toEqual(selection)
  })
})
