import { assistantReply, toolName, type AssistantReply, type SourceRef, type ToolName, type ToolOutcome } from '@gde/contracts'
import type { AssistantModel, ModelExchange, ModelStep } from '../llm/assistant-model.ts'
import type { AssistantRepository } from './repository.ts'
import { buildModelContext } from './context.ts'
import type { ToolContext, ToolRegistry } from './tools.ts'
import { recordAssistantFailure, recordToolMetrics, withTelemetryTrace } from '../telemetry/metrics.ts'
import { toLlmError } from '../llm/errors.ts'
import type { createPhotoSearchService } from '../photo-search/service.ts'
import type { PhotoSearchView } from '@gde/contracts'

const MAX_TOOL_CALLS = 8
const TURN_BUDGET_MS = 120_000
const HISTORY_TURNS = 12
const CAPABILITY_ANSWER = 'Я помощник инвентаря. Могу искать вещи и места хранения, показывать их сведения и считать записи по заданным условиям. Также могу подготовить создание или изменение вещи и места хранения: данные изменятся только после вашего подтверждения. Удаление выполняется в обычном интерфейсе. Спросите, например: «Найди шуруповёрт», «Сколько вещей в гараже?» или «Перенеси фонарь в коробку у двери».'
const UNSUPPORTED_ANSWER = 'Я помощник инвентаря и могу отвечать только на вопросы о вещах и местах хранения в приложении. На этот вопрос я ответить не могу. Задайте вопрос о поиске, просмотре, подсчёте или изменении записей инвентаря.'

export interface RunnerClock { now(): string; monotonic(): number }
export interface AssistantRunner { run(turnId: string, signal: AbortSignal): Promise<void> }

function photoSearchEvent(view: PhotoSearchView): Extract<import('@gde/contracts').AssistantEventPart, { type: 'photo_search' }> {
  return {
    type: 'photo_search', searchId: view.id, photoIds: [], candidates: view.candidates, state: view.state,
    selectedId: view.selectedId, query: view.query, question: view.question, answer: view.answer, matches: view.matches,
  }
}

function safeNotice(error: string): { code: string; text: string } {
  switch (error) {
    case 'turn_limit': return { code: 'turn_limit', text: 'Не удалось безопасно завершить запрос: превышен лимит операций. Уточните запрос и попробуйте ещё раз.' }
    case 'turn_timeout': return { code: 'turn_timeout', text: 'Обработка заняла слишком много времени. Попробуйте ещё раз.' }
    case 'ai_budget_exhausted': return { code: 'ai_budget_exhausted', text: 'Дневной бюджет AI исчерпан. Попробуйте после 00:00 по Москве.' }
    case 'ai_busy': return { code: 'ai_busy', text: 'Сейчас много запросов. Попробуйте через несколько секунд.' }
    case 'llm_unavailable': return { code: 'llm_unavailable', text: 'AI-помощник временно недоступен. Попробуйте позже.' }
    case 'invalid_reply': return { code: 'invalid_reply', text: 'Не удалось проверить ответ помощника. Уточните запрос и попробуйте ещё раз.' }
    case 'tool_error': return { code: 'tool_error', text: 'Одна из операций завершилась ошибкой. Я не могу подтвердить итоговый ответ; проверьте данные и повторите запрос.' }
    default: return { code: 'assistant_failed', text: 'Не удалось обработать запрос. Попробуйте ещё раз.' }
  }
}

function failureOutcome(code: string): ToolOutcome {
  return { status: 'error', error: { code, message: 'Вызов инструмента не выполнен.', retryable: false } }
}

type ReplyParseResult = { reply: AssistantReply; failure?: never } | { reply: null; failure: string }

function isCapabilityQuestion(text: string): boolean {
  const normalized = text.trim().toLocaleLowerCase('ru-RU').replace(/[?!.,;:]+$/gu, '').replace(/\s+/gu, ' ')
  return /^(?:а\s+)?(?:что\s+(?:(?:ты|вы)\s+)?(?:умеешь|умеет|умеете|можешь|может|можете)(?:\s+делать)?|что\s+умеет\s+(?:этот\s+)?помощник|какие\s+(?:у\s+тебя\s+)?(?:возможности|функции)|чем\s+(?:ты|вы)\s+можешь\s+помочь|как\s+(?:ты|вы)\s+можешь\s+помочь)$/iu.test(normalized)
}

function unsupportedReply(): AssistantReply {
  return { kind: 'unsupported', text: UNSUPPORTED_ANSWER, sources: [] }
}

function parseReply(value: unknown, evidence: Map<string, SourceRef[]>, hadSuccessfulTool: boolean): ReplyParseResult {
  let candidate = value
  if (typeof candidate === 'string') {
    const text = candidate.trim().replace(/^```(?:json)?\s*/iu, '').replace(/\s*```$/u, '')
    try { candidate = JSON.parse(text) as unknown }
    catch {
      if (!text) return { reply: null, failure: 'empty_reply' }
      if (text.length > 4000) return { reply: null, failure: 'reply_too_long' }
      if (evidence.size === 0) return { reply: unsupportedReply() }
      return { reply: { kind: text.endsWith('?') || text.endsWith('？') ? 'clarification' : 'answer', text, sources: trustedSources(evidence) } }
    }
  }
  const parsed = assistantReply.safeParse(candidate)
  if (!parsed.success && candidate && typeof candidate === 'object' && (candidate as Record<string, unknown>).kind === 'unsupported') return { reply: unsupportedReply() }
  if (parsed.success && parsed.data.kind === 'unsupported') return { reply: unsupportedReply() }
  if (parsed.success && parsed.data.kind === 'answer' && evidence.size === 0 && !hadSuccessfulTool) return { reply: unsupportedReply() }
  if (parsed.success && citationsValid(parsed.data, evidence)) return { reply: parsed.data }

  if (!candidate || typeof candidate !== 'object') return { reply: null, failure: 'invalid_reply_shape' }
  const raw = candidate as Record<string, unknown>
  if (typeof raw.text !== 'string' || !raw.text.trim()) return { reply: null, failure: 'missing_reply_text' }
  if (raw.text.length > 4000) return { reply: null, failure: 'reply_too_long' }
  if (evidence.size === 0) return { reply: null, failure: parsed.success ? 'invalid_citations' : 'reply_schema_without_evidence' }
  return { reply: {
    kind: raw.kind === 'clarification' ? 'clarification' : 'answer',
    text: raw.text.trim(),
    sources: trustedSources(evidence),
  } }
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
  modelId?: string
  clock: RunnerClock
  photoSearch?: Pick<ReturnType<typeof createPhotoSearchService>, 'processExisting' | 'select'>
}): AssistantRunner {
  const { repository, tools, model, modelId = 'unknown', clock, photoSearch } = options

  return {
    async run(turnId, signal) {
      const initial = repository.getTurn(turnId)
      if (!initial || initial.status !== 'running') return
      const conversationId = initial.conversationId
      const started = clock.monotonic()
      const startedAt = clock.now()
      let totalCalls = 0
      let hadToolError = false
      let hadSuccessfulTool = false
      const context = repository.getContext(conversationId, turnId, HISTORY_TURNS)
      let history: ModelExchange[] = buildModelContext(context)
      const evidence = new Map<string, SourceRef[]>()
      const fail = (code: string, phase: Parameters<typeof recordAssistantFailure>[0]['phase'] = 'runner', diagnosticCode?: string) => {
        const notice = safeNotice(code)
        repository.appendEvents(turnId, [{ type: 'notice', ...notice }])
        repository.finishTurn(turnId, 'failed', { code: notice.code })
        recordAssistantFailure({ model: modelId, traceId: turnId, startedAt, durationMs: clock.monotonic() - started, phase, errorCode: code, ...(diagnosticCode ? { diagnosticCode } : {}) })
      }

      try {
        if (context.currentPhotoMessage) {
          if (!photoSearch) { fail('assistant_failed'); return }
          const result = await photoSearch.processExisting(context.currentPhotoMessage.searchId, signal)
          repository.appendEvents(turnId, [photoSearchEvent(result)])
          repository.finishTurn(turnId, 'completed')
          return
        }
        if (context.currentPhotoSelection) {
          if (!photoSearch) { fail('assistant_failed'); return }
          const result = await photoSearch.select(context.currentPhotoSelection.searchId, {
            candidateId: context.currentPhotoSelection.candidateId,
            ...(context.currentPhotoSelection.query ? { query: context.currentPhotoSelection.query } : {}),
          })
          repository.appendEvents(turnId, [photoSearchEvent(result)])
          repository.finishTurn(turnId, 'completed')
          return
        }
        if (isCapabilityQuestion(context.currentUserText)) {
          repository.appendEvents(turnId, [{ type: 'assistant_reply', reply: { kind: 'answer', text: CAPABILITY_ANSWER, sources: [] } }])
          repository.finishTurn(turnId, 'completed')
          return
        }
        while (true) {
          const remaining = TURN_BUDGET_MS - (clock.monotonic() - started)
          if (remaining <= 0) { fail('turn_timeout', 'turn_budget'); return }
          if (signal.aborted) { fail('assistant_failed', 'runner', 'aborted'); return }
          const request = budgetSignal(signal, remaining)
          let step: ModelStep
          let modelTimer: ReturnType<typeof setTimeout> | undefined
          try {
            const deadline = new Promise<never>((_resolve, reject) => { modelTimer = setTimeout(() => reject(new Error('turn_timeout')), remaining) })
            step = await Promise.race([withTelemetryTrace(turnId, () => model.next(history, tools.definitions(), request.signal)), deadline])
          } catch (error) {
            if (clock.monotonic() - started >= TURN_BUDGET_MS) { fail('turn_timeout', 'turn_budget'); return }
            const llmError = toLlmError(error)
            const failureCode = llmError.kind === 'timeout' ? 'turn_timeout'
              : llmError.kind === 'budget' ? 'ai_budget_exhausted'
                : llmError.kind === 'busy' ? 'ai_busy'
                  : llmError.kind === 'unavailable' ? 'llm_unavailable'
                    : 'assistant_failed'
            fail(failureCode, 'model_call', llmError.kind)
            return
          } finally {
            if (modelTimer !== undefined) clearTimeout(modelTimer)
            request.dispose()
          }

          if (clock.monotonic() - started >= TURN_BUDGET_MS) { fail('turn_timeout', 'turn_budget'); return }

          if (!Array.isArray(step.calls)) { fail('invalid_reply', 'model_response', 'calls_not_array'); return }
          if (step.calls.length === 0) {
            if (hadToolError) { fail('tool_error', 'tool_execution'); return }
            const parsed = parseReply(step.reply, evidence, hadSuccessfulTool)
            if (!parsed.reply) { fail('invalid_reply', 'reply_validation', parsed.failure); return }
            repository.appendEvents(turnId, [{ type: 'assistant_reply', reply: parsed.reply }])
            repository.finishTurn(turnId, 'completed')
            return
          }

          const normalized: Array<{ id: string; name: ToolName; input: unknown }> = []
          for (const call of step.calls) {
            const parsedName = toolName.safeParse(call.name)
            if (!parsedName.success) { fail('invalid_reply', 'tool_call_validation', 'unknown_tool'); return }
            if (typeof call.id !== 'string' || call.id.length === 0) { fail('invalid_reply', 'tool_call_validation', 'missing_tool_call_id'); return }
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
              const output = failureOutcome('call_skipped')
              recordToolMetrics(call.name, 'skipped', 0, turnId, 'call_skipped', call.input, output)
              resultEntries.push({ id: call.id, name: call.name, output })
              continue
            }
            if (index >= batchAllowed || clock.monotonic() - started >= TURN_BUDGET_MS || signal.aborted) {
              const output = failureOutcome('call_skipped')
              recordToolMetrics(call.name, 'skipped', 0, turnId, 'call_skipped', call.input, output)
              resultEntries.push({ id: call.id, name: call.name, output })
              continue
            }
            const remainingForTool = Math.max(1, TURN_BUDGET_MS - (clock.monotonic() - started))
            const bounded = budgetSignal(signal, remainingForTool)
            const ctx: ToolContext = { conversationId, turnId, toolCallId: call.id, signal: bounded.signal }
            const toolStarted = clock.monotonic()
            let outcome: ToolOutcome
            let toolTimer: ReturnType<typeof setTimeout> | undefined
            try {
              const deadline = new Promise<never>((_resolve, reject) => { toolTimer = setTimeout(() => reject(new Error('turn_timeout')), remainingForTool) })
              outcome = await Promise.race([withTelemetryTrace(turnId, () => tools.execute(call.name, call.input, ctx)), deadline])
            }
            catch { outcome = failureOutcome('tool_failed') }
            finally {
              if (toolTimer !== undefined) clearTimeout(toolTimer)
              bounded.dispose()
              recordToolMetrics(call.name, outcome!.status, Math.max(0, (clock.monotonic() - toolStarted) / 1000), turnId, outcome!.status === 'error' ? outcome!.error.code : undefined, call.input, outcome!)
            }
            resultEntries.push({ id: call.id, name: call.name, output: outcome })
            if (outcome.status === 'ok') {
              hadSuccessfulTool = true
              evidence.set(call.id, refsFromOutcome(call.id, outcome))
            }
            if (outcome.status === 'error') hadToolError = true
            if (outcome.status === 'pending_confirmation') pendingAction = true
          }

          repository.appendEvents(turnId, resultEntries.map(({ id, output }) => ({ type: 'tool_result', toolCallId: id, outcome: output })))
          history = [...history, { role: 'calls', calls: normalized }, { role: 'results', results: resultEntries }]

          if (pendingAction) return
          if (clock.monotonic() - started >= TURN_BUDGET_MS) { fail('turn_timeout', 'turn_budget'); return }
          if (totalCalls >= MAX_TOOL_CALLS) { fail('turn_limit', 'turn_budget'); return }
        }
      } catch {
        const current = repository.getTurn(turnId)
        if (current?.status === 'running') fail('assistant_failed', 'runner', signal.aborted ? 'aborted' : 'unexpected_error')
      }
    },
  }
}

function citationsValid(reply: AssistantReply, evidence: Map<string, SourceRef[]>): boolean {
  const allowed = new Set([...evidence.values()].flat().map((ref) => `${ref.toolCallId}:${ref.entity}:${ref.entityId}:${ref.placeId}:${ref.match}`))
  return reply.sources.every((source) => allowed.has(`${source.toolCallId}:${source.entity}:${source.entityId}:${source.placeId}:${source.match}`))
}
