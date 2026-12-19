export class LlmError extends Error {
  readonly kind: 'timeout' | 'failed' | 'busy' | 'budget' | 'unavailable'

  constructor(kind: LlmError['kind'], cause: unknown) {
    const messages = {
      timeout: 'Модель не ответила вовремя.',
      failed: 'Не удалось получить ответ модели.',
      busy: 'Сейчас много запросов. Попробуйте через несколько секунд.',
      budget: 'Дневной бюджет AI исчерпан. Попробуйте после 00:00 по Москве.',
      unavailable: 'AI-сервис временно недоступен. Попробуйте позже.',
    }
    super(messages[kind], { cause })
    this.name = 'LlmError'
    this.kind = kind
  }
}

export function toLlmError(error: unknown): LlmError {
  if (error instanceof LlmError) return error

  let cause = error
  while (cause instanceof Error) {
    if (cause.name === 'TimeoutError' || cause.name === 'AbortError') return new LlmError('timeout', error)
    cause = cause.cause
  }

  return new LlmError('failed', error)
}
