import { assistantReply, toolName, type AssistantReply, type SourceRef, type ToolName, type ToolOutcome } from '@gde/contracts'
import type { AssistantModel, ModelExchange, ModelStep } from '../llm/assistant-model.ts'
import type { AssistantRepository } from './repository.ts'
import { buildModelContext } from './context.ts'
import type { ToolContext, ToolRegistry } from './tools.ts'

const MAX_TOOL_CALLS = 8
const TURN_BUDGET_MS = 120_000
const HISTORY_TURNS = 12

export interface RunnerClock { now(): string; monotonic(): number }
export interface AssistantRunner { run(turnId: string, signal: AbortSignal): Promise<void> }

function safeNotice(error: string): { code: string; text: string } {
  switch (error) {
    case 'turn_limit': return { code: 'turn_limit', text: 'Не удалось безопасно завершить запрос: превышен лимит операций. Уточните запрос и попробуйте ещё раз.' }
    case 'turn_timeout': return { code: 'turn_timeout', text: 'Обработка заняла слишком много времени. Попробуйте ещё раз.' }
    case 'invalid_reply': return { code: 'invalid_reply', text: 'Не удалось проверить ответ помощника. Уточните запрос и попробуйте ещё раз.' }
    case 'tool_error': return { code: 'tool_error', text: 'Одна из операций завершилась ошибкой. Я не могу подтвердить итоговый ответ; проверьте данные и повторите запрос.' }
    default: return { code: 'assistant_failed', text: 'Не удалось обработать запрос. Попробуйте ещё раз.' }
  }
}

function failureOutcome(code: string): ToolOutcome {
  return { status: 'error', error: { code, message: 'Вызов инструмента не выполнен.', retryable: false } }
}

function parseReply(value: unknown, evidence: Map<string, SourceRef[]>): AssistantReply | null {
  let candidate = value
  if (typeof candidate === 'string') {
    const text = candidate.trim().replace(/^```(?:json)?\s*/iu, '').replace(/\s*```$/u, '')
    try { candidate = JSON.parse(text) as unknown }
    catch {
      if (!text || text.length > 4000 || evidence.size === 0) return null
      return { kind: text.endsWith('?') || text.endsWith('？') ? 'clarification' : 'answer', text, sources: trustedSources(evidence) }
    }
  }
  const parsed = assistantReply.safeParse(candidate)
  if (parsed.success && citationsValid(parsed.data, evidence)) return parsed.data

  if (!candidate || typeof candidate !== 'object' || evidence.size === 0) return null
  const raw = candidate as Record<string, unknown>
  if (typeof raw.text !== 'string' || !raw.text.trim() || raw.text.length > 4000) return null
  return {
    kind: raw.kind === 'clarification' ? 'clarification' : 'answer',
    text: raw.text.trim(),
    sources: trustedSources(evidence),
  }
}

function trustedSources(evidence: Map<string, SourceRef[]>): SourceRef[] {
  const unique = new Map<string, SourceRef>()
  for (const refs of evidence.values()) for (const ref of refs) {
    unique.set(`${ref.toolCallId}:${ref.entity}:${ref.entityId}:${ref.placeId}:${ref.match}`, ref)
  }
  return [...unique.values()].slice(0, 20)
}

function refsFromOutcome(toolCallId: string, outcome: ToolOutcome): SourceRef[] {
  if (outcome.status !== 'ok' || !outcome.data || typeof outcome.data !== 'object') return []
  const data = outcome.data as Record<string, unknown>
  const refs: SourceRef[] = []
  const add = (entity: 'item' | 'place', entityId: unknown, placeId: unknown, match: 'direct' | 'possible' = 'direct') => {
    if (Number.isSafeInteger(entityId) && Number.isSafeInteger(placeId)) refs.push({ toolCallId, entity, entityId: entityId as number, placeId: placeId as number, match })
  }
  if (Array.isArray(data.hits)) for (const raw of data.hits) {
    if (!raw || typeof raw !== 'object') continue
    const ref = (raw as Record<string, unknown>).reference as Record<string, unknown> | undefined
    if (ref && (ref.entity === 'item' || ref.entity === 'place') && (ref.match === 'direct' || ref.match === 'possible')) add(ref.entity, ref.entityId, ref.placeId, ref.match)
  }
  const place = data.place as Record<string, unknown> | undefined
  if (place) {
    add('place', place.id, place.id)
    if (Array.isArray(data.items)) for (const item of data.items) {
      const row = item as Record<string, unknown>
      add('item', row.id, row.placeId)
    }
  }
  if (Array.isArray(data.items)) for (const row of data.items) {
    const item = row as Record<string, unknown>
    if (item && 'itemCount' in item) add('place', item.id, item.id)
  }
  const singleItem = data.item as Record<string, unknown> | undefined
  if (singleItem) add('item', singleItem.id, singleItem.placeId)
  const singlePlace = data.place as Record<string, unknown> | undefined
  if (singlePlace && 'itemCount' in singlePlace) add('place', singlePlace.id, singlePlace.id)
  return refs
}

function budgetSignal(parent: AbortSignal, remainingMs: number): { signal: AbortSignal; dispose(): void } {
  const controller = new AbortController()
  const abort = () => controller.abort(parent.reason)
  if (parent.aborted) abort()
  else parent.addEventListener('abort', abort, { once: true })
  const timer = setTimeout(() => controller.abort(new Error('turn_timeout')), Math.max(1, remainingMs))
  return { signal: controller.signal, dispose() { clearTimeout(timer); parent.removeEventListener('abort', abort) } }
}

export function createAssistantRunner(options: {
  repository: AssistantRepository
  tools: ToolRegistry
  model: AssistantModel
  clock: RunnerClock
}): AssistantRunner {
  const { repository, tools, model, clock } = options

  return {
    async run(turnId, signal) {
      const initial = repository.getTurn(turnId)
      if (!initial || initial.status !== 'running') return
      const conversationId = initial.conversationId
      const started = clock.monotonic()
      let totalCalls = 0
      let hadToolError = false
      let history: ModelExchange[] = buildModelContext(repository.getContext(conversationId, turnId, HISTORY_TURNS))
      const evidence = new Map<string, SourceRef[]>()
      const fail = (code: string) => {
        const notice = safeNotice(code)
        repository.appendEvents(turnId, [{ type: 'notice', ...notice }])
        repository.finishTurn(turnId, 'failed', { code: notice.code })
      }

      try {
        while (true) {
          const remaining = TURN_BUDGET_MS - (clock.monotonic() - started)
          if (remaining <= 0) { fail('turn_timeout'); return }
          if (signal.aborted) { fail('assistant_failed'); return }
          const request = budgetSignal(signal, remaining)
          let step: ModelStep
          let modelTimer: ReturnType<typeof setTimeout> | undefined
          try {
            const deadline = new Promise<never>((_resolve, reject) => { modelTimer = setTimeout(() => reject(new Error('turn_timeout')), remaining) })
            step = await Promise.race([model.next(history, tools.definitions(), request.signal), deadline])
          } catch {
            if (clock.monotonic() - started >= TURN_BUDGET_MS) { fail('turn_timeout'); return }
            throw new Error('model_failed')
          } finally {
            if (modelTimer !== undefined) clearTimeout(modelTimer)
            request.dispose()
          }

          if (clock.monotonic() - started >= TURN_BUDGET_MS) { fail('turn_timeout'); return }

          if (!Array.isArray(step.calls)) { fail('invalid_reply'); return }
          if (step.calls.length === 0) {
            if (hadToolError) { fail('tool_error'); return }
            const parsed = parseReply(step.reply, evidence)
            if (!parsed) { fail('invalid_reply'); return }
            repository.appendEvents(turnId, [{ type: 'assistant_reply', reply: parsed }])
            repository.finishTurn(turnId, 'completed')
            return
          }

          const normalized: Array<{ id: string; name: ToolName; input: unknown }> = []
          for (const call of step.calls) {
            const parsedName = toolName.safeParse(call.name)
            if (!parsedName.success || typeof call.id !== 'string' || call.id.length === 0) { fail('invalid_reply'); return }
            normalized.push({ id: call.id, name: parsedName.data, input: call.input })
          }
          repository.appendEvents(turnId, normalized.map((call) => ({ type: 'tool_call', toolCallId: call.id, name: call.name, input: call.input })))
          const remainingCalls = Math.max(0, MAX_TOOL_CALLS - totalCalls)
          const batchAllowed = Math.min(remainingCalls, normalized.length)
          totalCalls += normalized.length
          const resultEntries: Array<{ id: string; name: string; output: ToolOutcome }> = []
          let pendingAction = false

          for (let index = 0; index < normalized.length; index++) {
            const call = normalized[index]!
            if (pendingAction) {
              resultEntries.push({ id: call.id, name: call.name, output: failureOutcome('call_skipped') })
              continue
            }
            if (index >= batchAllowed || clock.monotonic() - started >= TURN_BUDGET_MS || signal.aborted) {
              resultEntries.push({ id: call.id, name: call.name, output: failureOutcome('call_skipped') })
              continue
            }
            const remainingForTool = Math.max(1, TURN_BUDGET_MS - (clock.monotonic() - started))
            const bounded = budgetSignal(signal, remainingForTool)
            const ctx: ToolContext = { conversationId, turnId, toolCallId: call.id, signal: bounded.signal }
            let outcome: ToolOutcome
            let toolTimer: ReturnType<typeof setTimeout> | undefined
            try {
              const deadline = new Promise<never>((_resolve, reject) => { toolTimer = setTimeout(() => reject(new Error('turn_timeout')), remainingForTool) })
              outcome = await Promise.race([tools.execute(call.name, call.input, ctx), deadline])
            }
            catch { outcome = failureOutcome('tool_failed') }
            finally { if (toolTimer !== undefined) clearTimeout(toolTimer); bounded.dispose() }
            resultEntries.push({ id: call.id, name: call.name, output: outcome })
            if (outcome.status === 'ok') evidence.set(call.id, refsFromOutcome(call.id, outcome))
            if (outcome.status === 'error') hadToolError = true
            if (outcome.status === 'pending_confirmation') pendingAction = true
          }

          repository.appendEvents(turnId, resultEntries.map(({ id, output }) => ({ type: 'tool_result', toolCallId: id, outcome: output })))
          history = [...history, { role: 'calls', calls: normalized }, { role: 'results', results: resultEntries }]

          if (pendingAction) return
          if (clock.monotonic() - started >= TURN_BUDGET_MS) { fail('turn_timeout'); return }
          if (totalCalls >= MAX_TOOL_CALLS) { fail('turn_limit'); return }
        }
      } catch {
        const current = repository.getTurn(turnId)
        if (current?.status === 'running') fail(signal.aborted ? 'assistant_failed' : 'assistant_failed')
      }
    },
  }
}

function citationsValid(reply: AssistantReply, evidence: Map<string, SourceRef[]>): boolean {
  const allowed = new Set([...evidence.values()].flat().map((ref) => `${ref.toolCallId}:${ref.entity}:${ref.entityId}:${ref.placeId}:${ref.match}`))
  return reply.sources.every((source) => allowed.has(`${source.toolCallId}:${source.entity}:${source.entityId}:${source.placeId}:${source.match}`))
}
