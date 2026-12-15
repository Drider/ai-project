import { createOpenAI } from '@ai-sdk/openai'
import type { LanguageModel } from 'ai'

export interface LlmConfig {
  baseURL: string
  apiKey: string
  visionModel: string
  textModel: string
}

export interface Models {
  vision: LanguageModel
  text: LanguageModel
}

export function createModels(config: LlmConfig): Models {
  const provider = createOpenAI({ baseURL: config.baseURL, apiKey: config.apiKey })

  return {
    vision: provider.chat(config.visionModel),
    text: provider.chat(config.textModel),
  }
}
