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
  })
})
