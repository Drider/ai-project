export type ReasoningEffort = 'none' | 'low' | 'high'

export interface AppEnv {
  llmBaseURL: string
  llmApiKey: string
  llmVisionModel: string
  llmTextModel: string
  visionReasoningEffort?: ReasoningEffort
  textReasoningEffort?: ReasoningEffort
  appAccessToken: string
  dataDir: string
  port: number
  corsOrigins: string[]
  gitSha: string
  photoStorageWarningBytes: number
  assistantEnabled: boolean
  assistantModel: string
  economyModel: string | null
  aiUserRequestLimit: number
  aiDailyBudgetRub: number
  embeddingModel: string | null
  embeddingBaseURL: string
  embeddingApiKey: string
}

function reasoningEffort(source: NodeJS.ProcessEnv, name: string): ReasoningEffort | undefined {
  const value = source[name]
  if (!value || value === 'default') return undefined
  if (value === 'none' || value === 'low' || value === 'high') return value
  throw new Error(`Некорректная переменная ${name}. Ожидается none, low, high или default.`)
}

function required(source: NodeJS.ProcessEnv, name: string): string {
  const value = source[name]?.trim()
  if (!value) throw new Error(`Не задана переменная ${name}.`)
  return value
}

function positiveInteger(source: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const value = source[name]
  if (value === undefined || value === '') return fallback
  const parsed = Number(value)
  if (!Number.isSafeInteger(parsed) || parsed <= 0) throw new Error(`Некорректная переменная ${name}.`)
  return parsed
}

function nonNegativeInteger(source: NodeJS.ProcessEnv, name: string, fallback: number, maximum: number): number {
  const value = source[name]
  if (value === undefined || value === '') return fallback
  const parsed = Number(value)
  if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > maximum) throw new Error(`Некорректная переменная ${name}.`)
  return parsed
}

export function readEnv(source: NodeJS.ProcessEnv = process.env): AppEnv {
  const llmBaseURL = required(source, 'LLM_BASE_URL')
  try {
    if (!['http:', 'https:'].includes(new URL(llmBaseURL).protocol)) throw new Error('invalid_protocol')
  } catch {
    throw new Error('Некорректная переменная LLM_BASE_URL.')
  }

  const appAccessToken = required(source, 'APP_ACCESS_TOKEN')
  if (appAccessToken.length < 32) throw new Error('Переменная APP_ACCESS_TOKEN должна содержать не менее 32 символов.')
  if (!/^[A-Za-z0-9._~+\/-]+=*$/u.test(appAccessToken)) {
    throw new Error('Переменная APP_ACCESS_TOKEN должна быть допустимым Bearer-токеном.')
  }
  for (const name of ['LLM_BASE_URL', 'LLM_API_KEY', 'LLM_VISION_MODEL', 'LLM_TEXT_MODEL', 'LLM_ASSISTANT_MODEL', 'LLM_ECONOMY_MODEL', 'LLM_EMBEDDING_MODEL', 'LLM_EMBEDDING_BASE_URL', 'LLM_EMBEDDING_API_KEY']) {
    if (source[name]?.includes('\n') || source[name]?.includes('\r')) throw new Error(`Переменная ${name} не должна содержать переносы строк.`)
  }

  const corsOrigins = (source.CORS_ORIGINS ?? '')
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean)

  const enabledRaw = source.ASSISTANT_ENABLED?.trim().toLowerCase() ?? 'false'
  if (enabledRaw !== 'true' && enabledRaw !== 'false') throw new Error('Некорректная переменная ASSISTANT_ENABLED.')
  const assistantEnabled = enabledRaw === 'true'
  const embeddingModel = source.LLM_EMBEDDING_MODEL?.trim() || null
  const economySetting = source.LLM_ECONOMY_MODEL?.trim()
  const economyModel = economySetting?.toLowerCase() === 'off' ? null : economySetting || 'mistralai/mistral-nemo'
  if (assistantEnabled && !embeddingModel) throw new Error('Не задана переменная LLM_EMBEDDING_MODEL.')
  const embeddingBaseURL = source.LLM_EMBEDDING_BASE_URL?.trim() || llmBaseURL
  try {
    if (!['http:', 'https:'].includes(new URL(embeddingBaseURL).protocol)) throw new Error('invalid_protocol')
  } catch {
    throw new Error('Некорректная переменная LLM_EMBEDDING_BASE_URL.')
  }

  return {
    llmBaseURL,
    llmApiKey: required(source, 'LLM_API_KEY'),
    llmVisionModel: required(source, 'LLM_VISION_MODEL'),
    llmTextModel: required(source, 'LLM_TEXT_MODEL'),
    visionReasoningEffort: reasoningEffort(source, 'LLM_VISION_REASONING_EFFORT'),
    textReasoningEffort: reasoningEffort(source, 'LLM_TEXT_REASONING_EFFORT'),
    appAccessToken,
    dataDir: source.DATA_DIR?.trim() || './data',
    port: positiveInteger(source, 'PORT', 3000),
    corsOrigins,
    gitSha: source.GIT_SHA?.trim() || 'dev',
    photoStorageWarningBytes: positiveInteger(source, 'PHOTO_STORAGE_WARNING_BYTES', 8_589_934_592),
    assistantEnabled,
    assistantModel: source.LLM_ASSISTANT_MODEL?.trim() || required(source, 'LLM_TEXT_MODEL'),
    economyModel,
    aiUserRequestLimit: positiveInteger(source, 'AI_USER_REQUEST_LIMIT', 1400),
    aiDailyBudgetRub: nonNegativeInteger(source, 'AI_DAILY_BUDGET_RUB', 100, 1_000_000),
    embeddingModel,
    embeddingBaseURL,
    embeddingApiKey: source.LLM_EMBEDDING_API_KEY?.trim() || required(source, 'LLM_API_KEY'),
  }
}
