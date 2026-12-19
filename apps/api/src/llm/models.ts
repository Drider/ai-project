import { createOpenAI } from '@ai-sdk/openai'
import { wrapLanguageModel } from 'ai'
import type { LanguageModel } from 'ai'
import { createModelMetricsMiddleware } from '../telemetry/metrics.ts'
import type { createAiAdmission } from './admission.ts'

export interface LlmConfig {
  baseURL: string
  apiKey: string
  visionModel: string
  textModel: string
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

  return {
    vision: wrapLanguageModel({ model: provider.chat(config.visionModel), middleware: createModelMetricsMiddleware('recognize', admission) }),
    text: wrapLanguageModel({ model: provider.chat(config.textModel), middleware: createModelMetricsMiddleware('ask', admission) }),
    ...(config.assistantModel ? { assistant: wrapLanguageModel({ model: provider.chat(config.assistantModel), middleware: createModelMetricsMiddleware('assistant', admission) }) } : {}),
    ...(config.economyModel ? { economy: wrapLanguageModel({ model: provider.chat(config.economyModel), middleware: createModelMetricsMiddleware('ask', admission) }) } : {}),
  }
}
