import { createOpenAI } from '@ai-sdk/openai'
import { defaultSettingsMiddleware, wrapLanguageModel } from 'ai'
import type { LanguageModel } from 'ai'
import type { ReasoningEffort } from '../env.ts'
import { createModelMetricsMiddleware } from '../telemetry/metrics.ts'
import type { createAiAdmission } from './admission.ts'

export interface LlmConfig {
  baseURL: string
  apiKey: string
  visionModel: string
  textModel: string
  visionReasoningEffort?: ReasoningEffort
  textReasoningEffort?: ReasoningEffort
  assistantModel?: string
  economyModel?: string | null
}

export interface Models {
  vision: LanguageModel
  text: LanguageModel
  assistant?: LanguageModel
  economy?: LanguageModel
}

export function getModelId(model: LanguageModel): string {
  return typeof model === 'string' ? model : model.modelId
}

export function createModels(config: LlmConfig, admission?: ReturnType<typeof createAiAdmission>): Models {
  const provider = createOpenAI({ baseURL: config.baseURL, apiKey: config.apiKey })

  function chat(modelId: string, operation: 'recognize' | 'ask' | 'assistant', reasoningEffort?: ReasoningEffort) {
    const metrics = createModelMetricsMiddleware(operation, admission)
    const middleware = reasoningEffort
      ? [metrics, defaultSettingsMiddleware({ settings: { providerOptions: { openai: { reasoningEffort } } } })]
      : metrics
    return wrapLanguageModel({ model: provider.chat(modelId), middleware })
  }

  return {
    vision: chat(config.visionModel, 'recognize', config.visionReasoningEffort),
    text: chat(config.textModel, 'ask', config.textReasoningEffort),
    ...(config.assistantModel ? { assistant: chat(config.assistantModel, 'assistant') } : {}),
    ...(config.economyModel ? { economy: chat(config.economyModel, 'ask') } : {}),
  }
}
