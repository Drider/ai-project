import { afterEach, describe, expect, it, vi } from 'vitest'
import { configureTelemetrySink, createModelMetricsMiddleware, recordToolMetrics, withTelemetryTrace } from './metrics.ts'

const previousMonitoringUrl = process.env.MONITORING_API_URL
const previousMonitoringToken = process.env.MONITORING_API_TOKEN

describe('telemetry trace correlation', () => {
  afterEach(() => {
    configureTelemetrySink(undefined)
    vi.unstubAllGlobals()
    if (previousMonitoringUrl === undefined) delete process.env.MONITORING_API_URL
    else process.env.MONITORING_API_URL = previousMonitoringUrl
    if (previousMonitoringToken === undefined) delete process.env.MONITORING_API_TOKEN
    else process.env.MONITORING_API_TOKEN = previousMonitoringToken
  })

  it('associates a model request with the assistant turn trace', async () => {
    const events: Array<Record<string, unknown>> = []
    configureTelemetrySink((event) => events.push(event))
    const middleware = createModelMetricsMiddleware('assistant')

    await withTelemetryTrace('turn-123', () => middleware.wrapGenerate({
      model: { modelId: 'deepseek/test' },
      params: { prompt: [{ role: 'user', content: 'synthetic prompt' }] },
      doGenerate: async () => ({
        content: [{ type: 'text', text: '{"kind":"answer"}' }],
        usage: { inputTokens: 2, outputTokens: 3, totalTokens: 5 },
        providerMetadata: {},
      }),
    } as never))

    expect(events).toContainEqual(expect.objectContaining({
      traceId: 'turn-123',
      operation: 'assistant',
      model: 'deepseek/test',
      status: 'success',
      phase: 'model_call',
    }))
  })

  it('captures tool request and result only when content collection is enabled, with secret keys redacted', async () => {
    process.env.MONITORING_API_URL = 'https://monitor.example'
    process.env.MONITORING_API_TOKEN = 'monitoring-test-token'
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ captureContent: true }), { status: 200 })))
    const events: Array<Record<string, unknown>> = []
    configureTelemetrySink((event) => events.push(event))

    recordToolMetrics('search_inventory', 'ok', 0.01, 'turn-123', undefined, { query: 'adapter', token: 'private-token' }, { hits: [{ name: 'adapter', apiKey: 'private-key' }] })
    await vi.waitFor(() => expect(events).toHaveLength(1))

    const serialized = JSON.stringify(events[0])
    expect(serialized).toContain('inputText')
    expect(serialized).toContain('outputText')
    expect(serialized).toContain('[redacted]')
    expect(serialized).not.toContain('private-token')
    expect(serialized).not.toContain('private-key')
  })
})

describe('image diagnostics', () => {
  afterEach(() => {
    configureTelemetrySink(undefined)
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
  })

  it.each([false, true])('omits image request and provider echo with raw capture enabled (failure=%s)', async (fails) => {
    vi.stubEnv('MONITORING_API_URL', 'https://monitor.example')
    vi.stubEnv('MONITORING_READ_TOKEN', 'test-token')
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ captureContent: true, captureRaw: true })))
    const events: Array<Record<string, unknown>> = []
    configureTelemetrySink((event) => events.push(event))
    const marker = 'synthetic-image-byte-marker'
    const temporaryUrl = 'https://example.invalid/temporary-photo'
    const middleware = createModelMetricsMiddleware('recognize')
    const call = () => middleware.wrapGenerate({
      model: { modelId: 'flash/vision' },
      params: { prompt: [{ role: 'user', content: [{ type: 'file', data: marker, mediaType: 'image/jpeg' }] }] },
      doGenerate: async () => {
        if (fails) throw Object.assign(new Error(`${marker} ${temporaryUrl}`), { requestBodyValues: marker, responseBody: marker })
        return {
          content: [{ type: 'text', text: marker }],
          request: { body: { image_url: { url: temporaryUrl } } },
          response: { body: marker },
        }
      },
    } as never)
    if (fails) await expect(call()).rejects.toThrow()
    else await call()
    await vi.waitFor(() => expect(events).toHaveLength(1))
    expect(events[0]).toMatchObject({ status: fails ? 'error' : 'success', phase: 'model_call' })
    expect(JSON.stringify(events[0])).not.toContain(marker)
    expect(JSON.stringify(events[0])).not.toContain(temporaryUrl)
  })
})

it('keeps photo-search model calls correlated and omits the derived query from raw capture', async () => {
  vi.stubEnv('MONITORING_API_URL', 'https://monitor.example')
  vi.stubEnv('MONITORING_READ_TOKEN', 'test-token')
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ captureContent: true, captureRaw: true })))
  const events: Array<Record<string, unknown>> = []
  configureTelemetrySink((event) => events.push(event))
  try {
    await withTelemetryTrace('photo-search-id', () => createModelMetricsMiddleware('ask').wrapGenerate({
      model: { modelId: 'flash/text' },
      params: { prompt: [{ role: 'user', content: 'temporary-photo-url-echoed-by-vision' }] },
      doGenerate: async () => ({ content: [{ type: 'text', text: '{"matches":[]}' }] }),
    } as never), { omitContent: true })
    await vi.waitFor(() => expect(events).toHaveLength(1))
    expect(events[0]).toMatchObject({ traceId: 'photo-search-id', operation: 'ask', status: 'success' })
    expect(JSON.stringify(events[0])).not.toContain('temporary-photo-url-echoed-by-vision')
  } finally {
    configureTelemetrySink(undefined)
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
  }
})
