export interface ModelTokenPrice { inputRubPerMillion: number; outputRubPerMillion: number }

function rubles(value: unknown): number | undefined {
  if (typeof value === 'string' && value.trim()) value = Number(value)
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
}

function usageCost(usage: unknown): number | undefined {
  if (!usage || typeof usage !== 'object') return undefined
  const fields = usage as Record<string, unknown>
  return rubles(fields.cost_rub) ?? rubles(fields.costRub)
}

function metadataCost(value: unknown, depth = 0): number | undefined {
  if (!value || typeof value !== 'object' || depth > 4) return undefined
  const cost = usageCost(value)
  if (cost !== undefined) return cost
  for (const entry of Object.values(value)) {
    const nested = metadataCost(entry, depth + 1)
    if (nested !== undefined) return nested
  }
  return undefined
}

// The SDK normalizes usage and can leave Polza's ruble charge only in the HTTP response.
// Never scan prompts, generated content or a currency-agnostic "cost" field.
export function reportedCostRub(result: unknown): number | undefined {
  if (!result || typeof result !== 'object') return undefined
  type Response = { body?: { usage?: unknown } }
  const { response, responses, usage, providerMetadata } = result as {
    response?: Response
    responses?: (Response | undefined)[]
    usage?: { raw?: unknown }
    providerMetadata?: unknown
  }
  if (responses && responses.length > 1) {
    // embedMany can split a batch. A partial sum would understate the charge.
    let total = 0
    for (const entry of responses) {
      const cost = usageCost(entry?.body?.usage)
      if (cost === undefined) return undefined
      total += cost
    }
    return rubles(total)
  }
  return usageCost(response?.body?.usage) ?? usageCost(responses?.[0]?.body?.usage)
    ?? usageCost(usage?.raw) ?? usageCost(usage) ?? metadataCost(providerMetadata)
}

// Оценка верхней границы по истории генераций и карточкам маршрутов Polza.ai на 19.12.2026.
// Gemini включает запас относительно одного контрольного счёта; Mistral округлён вверх по фактической строке costLines.
const prices: Record<string, ModelTokenPrice> = {
  'deepseek/deepseek-v4.1-flash': { inputRubPerMillion: 22.82, outputRubPerMillion: 162.04 },
  'google/gemini-3.1-flash-lite': { inputRubPerMillion: 32, outputRubPerMillion: 190 },
  'mistralai/mistral-nemo': { inputRubPerMillion: 4, outputRubPerMillion: 4 },
}

export function modelTokenPrice(modelId: string): ModelTokenPrice | undefined {
  const exact = prices[modelId]
  if (exact) return exact
  if (modelId === 'text-embedding-3-small') return { inputRubPerMillion: 3.03, outputRubPerMillion: 0 }
  return undefined
}

export function estimateCostRub(modelId: string, inputTokens: number, outputTokens: number): number | undefined {
  const price = modelTokenPrice(modelId)
  if (!price) return undefined
  return (inputTokens * price.inputRubPerMillion + outputTokens * price.outputRubPerMillion) / 1_000_000
}

export function estimateTextTokens(text: string): number {
  // Two UTF-16 code units per token is intentionally conservative for short Russian prompts.
  return Math.ceil([...text].length / 2)
}
