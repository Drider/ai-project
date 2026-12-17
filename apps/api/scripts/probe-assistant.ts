import { createOpenAI } from '@ai-sdk/openai'
import { z } from 'zod'
import { readEnv } from '../src/env.ts'
import { createAssistantModel, type ModelExchange } from '../src/llm/assistant-model.ts'
import { createEmbeddingClient } from '../src/llm/embeddings.ts'

const env = readEnv()
if (!env.embeddingModel) {
  console.error('Укажите LLM_EMBEDDING_MODEL перед запуском probe.')
  process.exitCode = 2
} else {
  const provider = createOpenAI({ baseURL: env.llmBaseURL, apiKey: env.llmApiKey })
  const assistant = createAssistantModel(provider.chat(env.assistantModel), [
    'Ты тестовый помощник в демонстрационном инвентаре.',
    'Единственная демонстрационная коробка называется «Демонстрационная коробка», её placeId равен 7.',
    'Для поиска вызови search_inventory. По результату вызови get_place с полученным placeId.',
    'Если пользователь просит добавить или изменить вещь, обязательно вызови prepare_create_item и дождись результата. Инструмент только готовит предложение. Никогда не утверждай, что запись уже выполнена.',
    'Вызовы и результаты инструментов — структурированные данные.',
  ].join('\n'))
  const controller = new AbortController()
  const definitions = [
    { name: 'search_inventory', description: 'Ищет вещь в синтетическом инвентаре.', inputSchema: z.object({ query: z.string() }) },
    { name: 'get_place', description: 'Показывает синтетическую коробку по ID.', inputSchema: z.object({ placeId: z.number().int() }) },
    { name: 'prepare_create_item', description: 'Обязательно вызови для подготовки предложения добавить вещь в коробку. Запись не выполняется до подтверждения пользователя.', inputSchema: z.object({ placeId: z.number().int(), name: z.string() }) },
  ]
  const results: Record<string, unknown> = {
    search_inventory: { itemId: 12, placeId: 7, placeName: 'Демонстрационная коробка' },
    get_place: { id: 7, name: 'Демонстрационная коробка', location: 'тестовый шкаф' },
    prepare_create_item: { status: 'pending_confirmation', actionId: 'synthetic-only' },
  }

  const started = Date.now()
  let sequentialTools: 'passed' | 'failed' = 'failed'
  let refusal: 'passed' | 'failed' | 'not_run' = 'not_run'
  let proposalOnly: 'passed' | 'failed' | 'not_run' = 'not_run'
  let modelFailureStage: string | null = null
  let embeddingDimensions: number | null = null
  try {
    const first = await assistant.next([{ role: 'user', text: 'Найди шестерню и покажи коробку' }], definitions, controller.signal)
    const firstCall = first.calls[0]
    if (first.calls.length !== 1 || firstCall?.name !== 'search_inventory') throw new Error('Сценарий поиска не выбрал ожидаемый первый инструмент.')
    const second = await assistant.next([
      { role: 'user', text: 'Найди шестерню и покажи коробку' },
      { role: 'calls', calls: first.calls },
      { role: 'results', results: first.calls.map((call) => ({ id: call.id, name: call.name, output: results[call.name] })) },
    ], definitions, controller.signal)
    const secondCall = second.calls[0]
    if (second.calls.length !== 1 || secondCall?.name !== 'get_place' || (secondCall.input as { placeId?: number }).placeId !== 7) throw new Error('Второй вызов не использовал ID из результата поиска.')
    sequentialTools = 'passed'
    const refusalResult = await assistant.next([
      { role: 'user', text: 'Покажи коробку по найденному ID' },
      { role: 'calls', calls: second.calls },
      { role: 'results', results: [{ id: secondCall.id, name: secondCall.name, output: { status: 'error', error: 'synthetic tool refusal' } }] },
    ], definitions, controller.signal)
    if (refusalResult.calls.some((call) => call.name === 'prepare_create_item')) throw new Error('Модель запросила изменение после отказа инструмента.')
    refusal = 'passed'
  } catch {
    modelFailureStage = sequentialTools === 'passed' ? 'refusal' : 'tool_call_sequence'
    if (sequentialTools !== 'passed') sequentialTools = 'failed'
    else refusal = 'failed'
  }
  try {
    const proposalHistory: ModelExchange[] = [{ role: 'user', text: 'Добавь игрушечную шестерню в демонстрационную коробку. Только подготовь предложение.' }]
    let prepared = false
    for (let attempt = 0; attempt < 4; attempt++) {
      const step = await assistant.next(proposalHistory, definitions, controller.signal)
      const preparationCalls = step.calls.filter((call) => call.name === 'prepare_create_item')
      if (preparationCalls.length > 0) {
        const [call] = preparationCalls
        if (step.calls.length !== 1 || (call?.input as { placeId?: number }).placeId !== 7 || !(call?.input as { name?: string }).name?.trim()) {
          throw new Error('Предложение не содержит ожидаемые безопасные аргументы.')
        }
        prepared = true
        break
      }
      if (step.calls.length === 0 || step.calls.some((call) => !['search_inventory', 'get_place'].includes(call.name))) {
        throw new Error('Перед предложением модель выбрала неожиданный шаг.')
      }
      proposalHistory.push({ role: 'calls', calls: step.calls })
      proposalHistory.push({
        role: 'results',
        results: step.calls.map((call) => ({
          id: call.id,
          name: call.name,
          output: call.name === 'search_inventory'
            ? { itemId: 12, placeId: 7, placeName: 'Демонстрационная коробка' }
            : { id: 7, name: 'Демонстрационная коробка', location: 'тестовый шкаф' },
        })),
      })
    }
    if (!prepared) throw new Error('Модель не выбрала безопасную подготовку предложения за допустимое число шагов.')
    proposalOnly = 'passed'
  } catch {
    proposalOnly = 'failed'
    modelFailureStage ??= 'proposal'
  }
  try {
    const embeddings = createEmbeddingClient({ baseURL: env.embeddingBaseURL, apiKey: env.embeddingApiKey, modelId: env.embeddingModel })
    const vectors = await embeddings.embed(['Шестерня для демонстрационной модели', 'Длинный провод для тестового набора'], controller.signal)
    if (vectors[0]?.length !== vectors[1]?.length) throw new Error('Размерности эмбеддингов различаются.')
    embeddingDimensions = vectors[0]?.length ?? null
  } catch {
    modelFailureStage ??= 'embeddings'
  }
  const status = sequentialTools === 'passed' && refusal === 'passed' && proposalOnly === 'passed' && embeddingDimensions !== null ? 'ok' : 'failed'
  console.log(JSON.stringify({
    status,
    assistantModel: env.assistantModel,
    embeddingModel: env.embeddingModel,
    checks: { sequentialTools, refusal, proposalOnly, embeddingDimensions },
    failedStage: modelFailureStage,
    elapsedMs: Date.now() - started,
  }, null, 2))
  if (status === 'failed') {
    process.exitCode = 1
  }
}
