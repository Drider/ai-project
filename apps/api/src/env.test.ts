import { describe, expect, it } from 'vitest'
import { readEnv } from './env.ts'

const validEnv = {
  LLM_BASE_URL: 'https://llm.example.invalid/v1',
  LLM_API_KEY: 'test-key',
  LLM_VISION_MODEL: 'test-vision',
  LLM_TEXT_MODEL: 'test-text',
  APP_ACCESS_TOKEN: 'test-token-with-more-than-thirty-two-characters',
}

describe('readEnv', () => {
  it('reads independent reasoning settings and supports restoring provider defaults', () => {
    const env = readEnv({ ...validEnv, LLM_VISION_REASONING_EFFORT: 'none', LLM_TEXT_REASONING_EFFORT: 'low' })
    expect(env.visionReasoningEffort).toBe('none')
    expect(env.textReasoningEffort).toBe('low')
    expect(readEnv({ ...validEnv, LLM_VISION_REASONING_EFFORT: 'default' }).visionReasoningEffort).toBeUndefined()
    expect(readEnv(validEnv).textReasoningEffort).toBeUndefined()
  })

  it.each(['LLM_VISION_REASONING_EFFORT', 'LLM_TEXT_REASONING_EFFORT'])('rejects invalid %s', (key) => {
    expect(() => readEnv({ ...validEnv, [key]: 'noen' })).toThrow(key)
  })

  it('rejects access tokens that cannot be sent as a Bearer token', () => {
    expect(() => readEnv({
      ...validEnv,
      APP_ACCESS_TOKEN: 'a token with whitespace and enough length to pass the size check',
    })).toThrow(/Bearer/)
  })

  it('accepts a printable Bearer token and keeps the 8 GiB default', () => {
    const env = readEnv(validEnv)
    expect(env.appAccessToken).toBe(validEnv.APP_ACCESS_TOKEN)
    expect(env.photoStorageWarningBytes).toBe(8_589_934_592)
    expect(env.economyModel).toBe('mistralai/mistral-nemo')
    expect(env.aiUserRequestLimit).toBe(1400)
    expect(env.aiDailyBudgetRub).toBe(100)
  })

  it('disables assistant by default and requires embeddings config when enabled', () => {
    expect(readEnv(validEnv).assistantEnabled).toBe(false)
    expect(() => readEnv({ ...validEnv, ASSISTANT_ENABLED: 'true' })).toThrow(/LLM_EMBEDDING_MODEL/)
    const enabled = readEnv({ ...validEnv, ASSISTANT_ENABLED: 'true', LLM_EMBEDDING_MODEL: 'test-embedding' })
    expect(enabled.assistantEnabled).toBe(true)
    expect(enabled.assistantModel).toBe('test-text')
    expect(enabled.embeddingBaseURL).toBe(validEnv.LLM_BASE_URL)
    expect(enabled.embeddingApiKey).toBe(validEnv.LLM_API_KEY)
  })

  it('rejects invalid assistant flags and embedding URLs', () => {
    expect(() => readEnv({ ...validEnv, ASSISTANT_ENABLED: 'yes' })).toThrow(/ASSISTANT_ENABLED/)
    expect(() => readEnv({ ...validEnv, LLM_EMBEDDING_BASE_URL: 'not-a-url' })).toThrow(/LLM_EMBEDDING_BASE_URL/)
    expect(readEnv({ ...validEnv, LLM_ECONOMY_MODEL: 'off' }).economyModel).toBeNull()
    expect(readEnv({ ...validEnv, AI_DAILY_BUDGET_RUB: '0' }).aiDailyBudgetRub).toBe(0)
    expect(() => readEnv({ ...validEnv, AI_USER_REQUEST_LIMIT: '0' })).toThrow(/AI_USER_REQUEST_LIMIT/)
    expect(() => readEnv({ ...validEnv, AI_DAILY_BUDGET_RUB: '-1' })).toThrow(/AI_DAILY_BUDGET_RUB/)
  })

  it('rejects non-HTTP model URLs and line breaks in assistant credentials', () => {
    expect(() => readEnv({ ...validEnv, LLM_BASE_URL: 'ftp://llm.example.invalid' })).toThrow(/LLM_BASE_URL/)
    expect(() => readEnv({ ...validEnv, ASSISTANT_ENABLED: 'true', LLM_EMBEDDING_MODEL: 'embed', LLM_EMBEDDING_API_KEY: 'secret\nnext' })).toThrow(/переносы строк/)
    expect(() => readEnv({ ...validEnv, LLM_ASSISTANT_MODEL: 'model\rnext' })).toThrow(/переносы строк/)
  })
})
