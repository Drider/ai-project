import { createOpenAI } from '@ai-sdk/openai'
import { wrapLanguageModel } from 'ai'
import type { LanguageModel } from 'ai'
import { createModelMetricsMiddleware } from '../telemetry/metrics.ts'

export interface LlmConfig {
  baseURL: string
  apiKey: string
  visionModel: string
  textModel: string
  assistantModel?: string
}

export interface Models {
  vision: LanguageModel
  text: LanguageModel
  assistant?: LanguageModel
}

export function createModels(config: LlmConfig): Models {
  const provider = createOpenAI({ baseURL: config.baseURL, apiKey: config.apiKey })

  return {
    vision: wrapLanguageModel({ model: provider.chat(config.visionModel), middleware: createModelMetricsMiddleware('recognize') }),
    text: wrapLanguageModel({ model: provider.chat(config.textModel), middleware: createModelMetricsMiddleware('ask') }),
    ...(config.assistantModel ? { assistant: wrapLanguageModel({ model: provider.chat(config.assistantModel), middleware: createModelMetricsMiddleware('assistant') }) } : {}),
  }
}
