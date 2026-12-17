import { describe, expect, it, vi } from 'vitest'
import { createDiagnosticToolExecutor } from './tools.ts'

describe('observer diagnostic tools', () => {
  it('requests a summary from the bounded monitoring endpoint', async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response('{"rows":[]}', { status: 200 }))
    const tools = createDiagnosticToolExecutor({ apiURL: 'http://observer:3100', apiToken: 'secret', fetch: fetcher })
    const result = await tools.execute('get_summary', { from: '2026-12-17T00:00:00.000Z', to: '2026-12-18T00:00:00.000Z' }, AbortSignal.timeout(1000))
    expect(result).toEqual({ rows: [] })
    expect(String(fetcher.mock.calls[0]?.[0])).toContain('/internal/summary?')
    expect((fetcher.mock.calls[0]?.[1]?.headers as Record<string, string>).authorization).toBe('Bearer secret')
  })

  it('rejects invalid periods and arbitrary endpoints before fetching', async () => {
    const fetcher = vi.fn<typeof fetch>()
    const tools = createDiagnosticToolExecutor({ apiURL: 'http://observer:3100', apiToken: 'secret', fetch: fetcher })
    await expect(tools.execute('get_summary', { from: '2026-12-18T00:00:00Z', to: '2026-12-17T00:00:00Z' }, AbortSignal.timeout(1000))).rejects.toThrow('invalid_tool_period')
    await expect(tools.execute('get_summary', { from: '2026-12-17T00:00:00Z', to: '2026-12-18T00:00:00Z', url: 'http://evil' }, AbortSignal.timeout(1000))).rejects.toThrow('invalid_tool_arguments')
    await expect(tools.execute('run_shell', {}, AbortSignal.timeout(1000))).rejects.toThrow('unknown_tool')
    expect(fetcher).not.toHaveBeenCalled()
  })

  it('filters structured logs through the fixed internal API route', async () => {
    const fetcher=vi.fn<typeof fetch>().mockResolvedValue(new Response('{"rows":[]}',{status:200}))
    const tools=createDiagnosticToolExecutor({apiURL:'http://observer:3100',apiToken:'secret',fetch:fetcher})
    await tools.execute('get_logs',{from:'2026-12-17T00:00:00Z',to:'2026-12-18T00:00:00Z',limit:10,traceId:'trace-1',operation:'tool'},AbortSignal.timeout(1000))
    const url=new URL(String(fetcher.mock.calls[0]?.[0]))
    expect(url.pathname).toBe('/internal/logs')
    expect(url.searchParams.get('traceId')).toBe('trace-1')
    expect(url.searchParams.get('operation')).toBe('tool')
  })

  it('returns an explicit API error on tool failure', async () => {
    const tools = createDiagnosticToolExecutor({ apiURL: 'http://observer:3100', apiToken: 'secret', fetch: vi.fn<typeof fetch>().mockResolvedValue(new Response('{}', { status: 503 })) })
    await expect(tools.execute('get_trace', { traceId: 'trace-1' }, AbortSignal.timeout(1000))).rejects.toThrow('monitoring_api_http_503')
  })

  it('creates a setting proposal without issuing a write request', async () => {
    const fetcher = vi.fn<typeof fetch>()
    const proposeSetting = vi.fn().mockReturnValue({ prepared: true, changeId: 'draft-1', requiresOwnerConfirmation: true })
    const tools = createDiagnosticToolExecutor({ apiURL: 'http://observer:3100', apiToken: 'secret', fetch: fetcher, proposeSetting })
    const result = await tools.execute('propose_settings_change', { key: 'budgetRub', value: 700 }, AbortSignal.timeout(1000))
    expect(result).toMatchObject({ prepared: true, changeId: 'draft-1', requiresOwnerConfirmation: true })
    expect(proposeSetting).toHaveBeenCalledWith('budgetRub', 700)
    expect(fetcher).not.toHaveBeenCalled()
  })

  it('rejects unknown Prometheus selectors before calling the reader', async () => {
    const getTimeseries = vi.fn()
    const tools = createDiagnosticToolExecutor({ apiURL: 'http://observer:3100', apiToken: 'secret', getTimeseries })
    await expect(tools.execute('get_timeseries', { metric: 'toString', from: '2026-12-17T00:00:00Z', to: '2026-12-18T00:00:00Z' }, AbortSignal.timeout(1000))).rejects.toThrow('invalid_tool_arguments')
    expect(getTimeseries).not.toHaveBeenCalled()
  })
})
