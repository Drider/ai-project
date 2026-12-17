import { describe, expect, it, vi } from 'vitest'
import { createPrometheusReader } from './prometheus.ts'

describe('fixed Prometheus reader', () => {
  it('uses a fixed query and keeps time series within the configured point limit', async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({ status: 'success', data: { result: [{ metric: { instance: 'api' }, values: [[1, '1'], [2, '0.5']] }] } }), { status: 200 }))
    const query = createPrometheusReader({ baseURL: 'http://prometheus:9090', fetch: fetcher })
    const result = await query({ metric: 'targets_up', from: '2026-12-17T00:00:00Z', to: '2026-12-18T00:00:00Z' }, AbortSignal.timeout(1000))
    const url = new URL(String(fetcher.mock.calls[0]?.[0]))
    expect(url.pathname).toBe('/api/v1/query_range')
    expect(url.searchParams.get('query')).toBe('up')
    expect(Number(url.searchParams.get('step'))).toBeGreaterThanOrEqual(60)
    expect(result.series[0]?.values).toHaveLength(2)
  })

  it('rejects arbitrary PromQL and ranges outside retention before fetching', async () => {
    const fetcher = vi.fn<typeof fetch>()
    const query = createPrometheusReader({ baseURL: 'http://prometheus:9090', fetch: fetcher })
    await expect(query({ metric: 'up or vector(1)', from: '2026-12-17T00:00:00Z', to: '2026-12-18T00:00:00Z' }, AbortSignal.timeout(1000))).rejects.toThrow('unknown_prometheus_metric')
    await expect(query({ metric: 'targets_up', from: '2026-11-01T00:00:00Z', to: '2026-12-01T00:00:00Z' }, AbortSignal.timeout(1000))).rejects.toThrow('invalid_prometheus_range')
    expect(fetcher).not.toHaveBeenCalled()
  })
})
