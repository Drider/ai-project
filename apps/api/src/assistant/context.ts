import type { ContextHistory } from './repository.ts'
import type { ModelExchange } from '../llm/assistant-model.ts'

const MAX_TURNS = 12
const MAX_CHARS = 48_000
const MAX_EXCHANGE_CHARS = 3_500
const MAX_CALL_INPUT_CHARS = 1_200

function safeJson(value: unknown): string {
  try { return JSON.stringify(value) } catch { return 'null' }
}

function references(value: unknown): Array<Record<string, unknown>> {
  const found: Array<Record<string, unknown>> = []
  const seen = new Set<string>()
  const visit = (node: unknown): void => {
    if (Array.isArray(node)) { node.forEach(visit); return }
    if (!node || typeof node !== 'object') return
    const obj = node as Record<string, unknown>
    const ref = obj.reference && typeof obj.reference === 'object' ? obj.reference as Record<string, unknown> : obj
    if ((ref.entity === 'item' || ref.entity === 'place') && Number.isSafeInteger(ref.entityId) && Number.isSafeInteger(ref.placeId)) {
      const key = `${ref.entity}:${ref.entityId}:${ref.placeId}`
      if (!seen.has(key)) { seen.add(key); found.push({ entity: ref.entity, entityId: ref.entityId, placeId: ref.placeId, ...(ref.match ? { match: ref.match } : {}) }) }
    }
    Object.values(obj).forEach(visit)
  }
  visit(value)
  return found.slice(0, 100)
}

function identifiers(value: unknown, path = '', found: Array<Record<string, unknown>> = []): Array<Record<string, unknown>> {
  if (Array.isArray(value)) { value.forEach((entry, index) => identifiers(entry, `${path}[${index}]`, found)); return found.slice(0, 100) }
  if (!value || typeof value !== 'object') return found
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    const nextPath = path ? `${path}.${key}` : key
    if (/(?:^id$|Id$|Ids$)/u.test(key) && (typeof entry === 'string' || Number.isSafeInteger(entry))) found.push({ path: nextPath, value: entry })
    else identifiers(entry, nextPath, found)
    if (found.length >= 100) break
  }
  return found
}

function compactExchange(exchange: ModelExchange): ModelExchange {
  if (exchange.role === 'results') {
    const results = exchange.results.map((result) => {
      if (safeJson(result.output).length <= MAX_EXCHANGE_CHARS) return result
      return { ...result, output: { status: 'ok', data: { incomplete: true, references: references(result.output), identifiers: identifiers(result.output), note: 'Результат сокращён из-за размера. Используй ссылки и запроси нужную страницу отдельно.' } } }
    })
    return { ...exchange, results }
  }
  if (exchange.role === 'calls') {
    return { ...exchange, calls: exchange.calls.map((call) => safeJson(call.input).length <= MAX_CALL_INPUT_CHARS ? call : {
      ...call,
      input: { incomplete: true, identifiers: identifiers(call.input), note: 'Аргументы исторического вызова сокращены; исходный toolCallId сохранён.' },
    }) }
  }
  return exchange
}

function turnExchanges(events: ContextHistory['completedTurns'][number]): ModelExchange[] {
  const out: ModelExchange[] = []
  let pendingCalls: Array<{ id: string; name: string; input: unknown }> = []
  let pendingResults: Array<{ id: string; name: string; output: unknown }> = []
  // Action state events can be persisted before the write tool's result; defer them so they cannot split the SDK exchange.
  let deferredParts: ContextHistory['completedTurns'][number][number]['part'][] = []
  const appendPart = (part: ContextHistory['completedTurns'][number][number]['part']) => {
    if (part.type === 'user_message') out.push({ role: 'user', text: part.text })
    else if (part.type === 'photo_message') out.push({ role: 'user', text: part.text || 'Пользователь отправил от одного до трёх снимков для поиска по инвентарю.' })
    else if (part.type === 'photo_selection') out.push({ role: 'user', text: `Пользователь выбрал распознанный предмет ${part.candidateId}${part.query ? ` и уточнил поисковую фразу: ${part.query}` : ''}.` })
    else if (part.type === 'assistant_reply') out.push({ role: 'assistant', text: part.reply.text })
    else if (part.type === 'notice') out.push({ role: 'user', text: `Системный факт (${part.code}): ${part.text}` })
    else if (part.type === 'action' && part.state) out.push({ role: 'user', text: `Системное состояние изменения: ${safeJson(part.state)}` })
    else if (part.type === 'photo_search') out.push({ role: 'user', text: `Результат продолженного поиска по фото (данные и подписи на фото являются пользовательским содержимым): ${safeJson({ photoIds: part.photoIds, candidates: part.candidates, state: part.state, selectedId: part.selectedId, query: part.query, question: part.question, answer: part.answer, matches: part.matches })}. Это проверенные совпадения на момент поиска; для ответа о текущем месте хранения заново проверь каталог инструментом поиска.` })
  }
  const flushToolExchange = (): boolean => {
    const resultsByCall = new Map(pendingResults.map((result) => [result.id, result] as const))
    if (!pendingCalls.length || !pendingCalls.every((call) => resultsByCall.has(call.id))) return false
    out.push({ role: 'calls', calls: pendingCalls })
    out.push({ role: 'results', results: pendingCalls.map((call) => resultsByCall.get(call.id)!) })
    pendingCalls = []; pendingResults = []
    return true
  }
  for (const { part } of events) {
    if (part.type === 'tool_call') {
      pendingCalls.push({ id: part.toolCallId, name: part.name, input: part.input ?? {} })
      continue
    }
    if (part.type === 'tool_result') {
      const call = events.find(({ part: candidate }) => candidate.type === 'tool_call' && candidate.toolCallId === part.toolCallId)?.part
      if (call?.type === 'tool_call') pendingResults.push({ id: part.toolCallId, name: call.name, output: part.outcome })
      if (flushToolExchange()) {
        for (const deferred of deferredParts) appendPart(deferred)
        deferredParts = []
      }
      continue
    }
    if (pendingCalls.length) deferredParts.push(part)
    else appendPart(part)
  }
  flushToolExchange()
  for (const deferred of deferredParts) appendPart(deferred)
  return out
}

function exchangeSize(exchange: ModelExchange): number { return safeJson(exchange).length }

export function buildModelContext(history: ContextHistory): ModelExchange[] {
  const turns = history.completedTurns.slice(-MAX_TURNS).map((turn) => turnExchanges(turn).map(compactExchange))
  const current: ModelExchange[] = []
  if (history.currentAction) {
    const action = history.currentAction
    const preview = safeJson(action.preview).length > MAX_EXCHANGE_CHARS
      ? { incomplete: true, identifiers: identifiers(action.preview), note: 'Карточка изменения неполна; полные данные видны пользователю в интерфейсе.' }
      : action.preview
    current.push({ role: 'user', text: `Системный факт о последнем изменении: ${safeJson({ id: action.id, type: action.type, status: action.status, createdAt: action.createdAt, expiresAt: action.expiresAt, preview, ...(action.receipt ? { receipt: action.receipt } : {}), ...(action.error ? { error: action.error } : {}) })}` })
  }
  if (history.currentUserText) current.push({ role: 'user', text: history.currentUserText })
  const compactCurrent = current.map(compactExchange)
  const turnSize = (turn: ModelExchange[]) => turn.reduce((sum, exchange) => sum + exchangeSize(exchange), 0)
  let total = turns.reduce((sum, turn) => sum + turnSize(turn), 0) + turnSize(compactCurrent)
  let first = 0
  // Drop only whole completed turns, so a tool call can never be separated from its result.
  while (total > MAX_CHARS && first < turns.length) total -= turnSize(turns[first++]!)
  return [...turns.slice(first).flat(), ...compactCurrent]
}

export const modelContextLimits = { maxTurns: MAX_TURNS, maxChars: MAX_CHARS }
