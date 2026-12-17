import { describe, expect, it } from 'vitest'
import { DEFAULT_MONITORING_CONFIG, prepareMonitoringConfig, renderManagedFiles } from './configs.ts'

describe('restricted monitoring config preparation',()=>{
  it('renders bounded scrape, retention, resource and dashboard changes',()=>{
    const result=prepareMonitoringConfig({current:DEFAULT_MONITORING_CONFIG,patch:{scrapeIntervalSeconds:60,retentionDays:20,retentionSizeGB:2,resources:{prometheus:{memoryMB:1024,cpus:1}},addDashboardPanel:{title:'Ошибки модели',metric:'model_errors_24h'}}})
    expect(result.config.scrapeIntervalSeconds).toBe(60)
    expect(result.files['monitoring-managed/prometheus.yml']).toContain('scrape_interval: 60s')
    expect(result.files['monitoring-managed/prometheus.yml']).toContain('targets: [api:3000]')
    expect(result.files['monitoring-managed/grafana/dashboards/observer-managed.json']).toContain('Ошибки модели')
    const dashboard=JSON.parse(result.files['monitoring-managed/grafana/dashboards/observer-managed.json']) as {panels:Array<{targets:Array<{expr:string}>}>}
    expect(dashboard.panels[0]?.targets[0]?.expr).toContain('gde_llm_calls_total{outcome="error"}')
    expect(result.files['monitoring-managed/compose.observer-managed.yml']).toContain('--storage.tsdb.retention.time=20d')
    expect(result.files['monitoring-managed/compose.observer-managed.yml']).toContain('mem_limit: 1024m')
    expect(result.diff).toContain('+  scrape_interval: 60s')
    expect(result.paths).toEqual(['monitoring-managed/prometheus.yml','monitoring-managed/grafana/dashboards/observer-managed.json','monitoring-managed/compose.observer-managed.yml'])
  })

  it('rejects unknown paths, extra targets, privilege fields and arbitrary queries',()=>{
    expect(()=>prepareMonitoringConfig({current:DEFAULT_MONITORING_CONFIG,patch:{'../../.env':'LEAK'} as never})).toThrow('unsupported_config_field')
    expect(()=>prepareMonitoringConfig({current:DEFAULT_MONITORING_CONFIG,patch:{targets:['evil.example:443']} as never})).toThrow('unsupported_config_field')
    expect(()=>prepareMonitoringConfig({current:DEFAULT_MONITORING_CONFIG,patch:{resources:{prometheus:{privileged:true}}} as never})).toThrow('unsupported_config_field')
    expect(()=>prepareMonitoringConfig({current:DEFAULT_MONITORING_CONFIG,patch:{addDashboardPanel:{title:'external query',metric:'up or vector(1)'} as never}})).toThrow('unsupported_dashboard_metric')
  })

  it('rejects invalid limits and unsafe dashboard titles',()=>{
    expect(()=>prepareMonitoringConfig({current:DEFAULT_MONITORING_CONFIG,patch:{scrapeIntervalSeconds:1}})).toThrow('scrape_interval_out_of_range')
    expect(()=>prepareMonitoringConfig({current:DEFAULT_MONITORING_CONFIG,patch:{resources:{prometheus:{memoryMB:8192}}}})).toThrow('memory_limit_out_of_range')
    expect(()=>prepareMonitoringConfig({current:DEFAULT_MONITORING_CONFIG,patch:{addDashboardPanel:{title:'bad\nname',metric:'host_cpu_percent'}}})).toThrow('invalid_dashboard_title')
  })

  it('renders JSON dashboards with a fixed Prometheus datasource and safe empty default',()=>{
    const files=renderManagedFiles(DEFAULT_MONITORING_CONFIG)
    const dashboard=JSON.parse(files['monitoring-managed/grafana/dashboards/observer-managed.json']) as {panels:unknown[];uid:string}
    expect(dashboard).toMatchObject({uid:'observer-managed',panels:[]})
    expect(files['monitoring-managed/compose.observer-managed.yml']).not.toMatch(/image:|volumes:|privileged:|network_mode:/u)
  })
})
