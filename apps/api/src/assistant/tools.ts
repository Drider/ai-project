import {
  actionSpec,
  toolInputSchemas,
  toolNames,
  toolOutputSchemas,
  type ActionView,
  type ToolInputMap,
  type ToolName,
  type ToolOutcome,
} from '@gde/contracts'
import type { InventoryQueries } from '../inventory/queries.ts'
import type { InventorySearchInput } from '../rag/search.ts'
import type { ActionService } from './actions.ts'
import type { AssistantRepository } from './repository.ts'
import type { ModelToolDefinition } from '../llm/assistant-model.ts'

export interface ToolContext {
  conversationId: string
  turnId: string
  toolCallId: string
  signal: AbortSignal
}
export interface InventorySearch { search(input: InventorySearchInput, signal?: AbortSignal): Promise<unknown> }
export interface ToolRegistry {
  definitions(): ModelToolDefinition[]
  execute(name: string, input: unknown, ctx: ToolContext): Promise<ToolOutcome>
}

const descriptions: Record<ToolName, string> = {
  search_inventory: 'Ищет по собственному инвентарю по смыслу и точным словам. Используй для поиска предметов и коробок.',
  list_places: 'Показывает страницу коробок и мест хранения с необязательными фильтрами.',
  get_place: 'Показывает сведения о месте хранения и страницу его содержимого. Используй следующий курсор для продолжения.',
  get_item: 'Показывает вещь и место, где она находится, по ID.',
  count_inventory: 'Считает записи вещей или мест хранения с заданными фильтрами. Это число записей, не количество физических единиц.',
  create_place: 'Готовит создание места хранения. Изменение произойдёт только после подтверждения пользователем.',
  update_place: 'Готовит изменение места хранения. Изменение произойдёт только после подтверждения пользователем.',
  add_items: 'Готовит добавление вещей в место хранения. Изменение произойдёт только после подтверждения пользователем.',
  update_item: 'Готовит изменение вещи. Изменение произойдёт только после подтверждения пользователем.',
  move_item: 'Готовит перенос вещи. Изменение произойдёт только после подтверждения пользователем.',
}
const writes = new Set<ToolName>(['create_place', 'update_place', 'add_items', 'update_item', 'move_item'])
const safeErrors: Record<string, ToolOutcome> = {
  not_found: { status: 'error', error: { code: 'not_found', message: 'Запись с указанным ID не найдена. Проверь ID через поиск.', retryable: false } },
  pending_confirmation: { status: 'error', error: { code: 'pending_confirmation', message: 'Сначала завершите ожидающее подтверждение изменения.', retryable: false } },
  turn_not_active: { status: 'error', error: { code: 'turn_not_active', message: 'Ход диалога уже завершён. Повторите запрос.', retryable: false } },
}
const invalidInput: ToolOutcome = { status: 'error', error: { code: 'invalid_input', message: 'Аргументы инструмента имеют неверный формат.', retryable: false } }
const unavailable: ToolOutcome = { status: 'error', error: { code: 'tool_failed', message: 'Не удалось выполнить операцию. Попробуйте ещё раз.', retryable: true } }

export function createToolRegistry(options: {
  queries: InventoryQueries
  search: InventorySearch
  actions: ActionService
  repository: AssistantRepository
}): ToolRegistry {
  const { queries, search, actions, repository } = options
  return {
    definitions() {
      return toolNames.map((name) => ({ name, description: descriptions[name], inputSchema: toolInputSchemas[name] }))
    },
    async execute(name, rawInput, ctx) {
      if (!toolNames.includes(name as ToolName)) return { status: 'error', error: { code: 'unknown_tool', message: 'Этот инструмент недоступен.', retryable: false } }
      const toolName = name as ToolName
      const parsed = toolInputSchemas[toolName].safeParse(rawInput)
      if (!parsed.success) return invalidInput
      const turn = repository.getTurn(ctx.turnId)
      if (!turn || turn.conversationId !== ctx.conversationId || turn.status !== 'running') return safeErrors.turn_not_active!
      if (ctx.signal.aborted) return { status: 'error', error: { code: 'cancelled', message: 'Выполнение остановлено.', retryable: true } }

      try {
        if (writes.has(toolName)) {
          const spec = actionSpec.parse({ type: toolName, input: parsed.data })
          const action: ActionView = actions.prepare(ctx.conversationId, ctx.turnId, ctx.toolCallId, spec)
          return { status: 'pending_confirmation', action }
        }

        let data: unknown
        switch (toolName) {
          case 'search_inventory': data = await search.search(parsed.data as ToolInputMap['search_inventory'], ctx.signal); break
          case 'list_places': data = queries.listPlaces(parsed.data as ToolInputMap['list_places']); break
          case 'get_place': {
            data = queries.getPlacePage(parsed.data as ToolInputMap['get_place'])
            if (!data) return safeErrors.not_found!
            break
          }
          case 'get_item': {
            const found = queries.getItem((parsed.data as ToolInputMap['get_item']).itemId)
            if (!found) return safeErrors.not_found!
            data = found
            break
          }
          case 'count_inventory': data = queries.count(parsed.data as ToolInputMap['count_inventory']); break
        }
        const output = toolOutputSchemas[toolName].safeParse(data)
        if (!output.success) return unavailable
        return { status: 'ok', data: output.data }
      } catch (error) {
        const code = error instanceof Error ? error.message : ''
        return safeErrors[code] ?? unavailable
      }
    },
  }
}
