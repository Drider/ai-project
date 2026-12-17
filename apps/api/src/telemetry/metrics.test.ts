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
