export interface ModelTokenPrice { inputRubPerMillion: number; outputRubPerMillion: number }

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
