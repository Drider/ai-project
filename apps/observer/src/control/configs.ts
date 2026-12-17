import { MANAGED_CONFIG_PATHS, MANAGED_RELEASE, SUPPORTED_DASHBOARD_METRICS } from './policy.ts'

export type ManagedService = 'prometheus' | 'grafana' | 'node-exporter' | 'observer'
export type ManagedMonitoringConfig = {
  scrapeIntervalSeconds: number
  retentionDays: number
  retentionSizeGB: number
  resources: Record<ManagedService,{memoryMB:number;cpus:number}>
  dashboardPanels: Array<{title:string;metric:keyof typeof SUPPORTED_DASHBOARD_METRICS}>
}
export type MonitoringConfigPatch = {
  scrapeIntervalSeconds?: number
  retentionDays?: number
  retentionSizeGB?: number
  resources?: Partial<Record<ManagedService,{memoryMB?:number;cpus?:number}>>
  addDashboardPanel?: {title:string;metric:keyof typeof SUPPORTED_DASHBOARD_METRICS}
}

export const DEFAULT_MONITORING_CONFIG: ManagedMonitoringConfig = {
  scrapeIntervalSeconds:30,
  retentionDays:15,
  retentionSizeGB:1,
  resources:{
    prometheus:{memoryMB:512,cpus:0.5},
    grafana:{memoryMB:512,cpus:0.5},
    'node-exporter':{memoryMB:64,cpus:0.1},
    observer:{memoryMB:256,cpus:0.25},
  },
  dashboardPanels:[],
}

const services:ManagedService[]=['prometheus','grafana','node-exporter','observer']
const resourceBounds:Record<ManagedService,{memoryMB:[number,number];cpus:[number,number]}>= {
  prometheus:{memoryMB:[256,4096],cpus:[0.25,4]},
  grafana:{memoryMB:[256,4096],cpus:[0.25,4]},
  'node-exporter':{memoryMB:[32,512],cpus:[0.05,1]},
  observer:{memoryMB:[128,2048],cpus:[0.1,2]},
}

function record(value: unknown): value is Record<string,unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}
function onlyKeys(value: Record<string,unknown>, allowed: string[]) {
  if(Object.keys(value).some((key)=>!allowed.includes(key)))throw new Error('unsupported_config_field')
}
function integer(value: unknown,min:number,max:number,code:string) {
  if(!Number.isSafeInteger(value)||Number(value)<min||Number(value)>max)throw new Error(code)
  return Number(value)
}
function decimal(value: unknown,min:number,max:number,code:string) {
  if(typeof value!=='number'||!Number.isFinite(value)||value<min||value>max)throw new Error(code)
  if(Math.abs(Math.round(value*100)-value*100)>1e-8)throw new Error('cpu_limit_precision_invalid')
  return value
}

function validateConfig(config: ManagedMonitoringConfig): ManagedMonitoringConfig {
  integer(config.scrapeIntervalSeconds,15,300,'scrape_interval_out_of_range')
  integer(config.retentionDays,1,30,'retention_days_out_of_range')
  integer(config.retentionSizeGB,1,10,'retention_size_out_of_range')
  if(!record(config.resources))throw new Error('invalid_resources')
  onlyKeys(config.resources,services)
  for(const service of services) {
    const resource=config.resources[service]
    if(!record(resource))throw new Error('invalid_resources')
    onlyKeys(resource,['memoryMB','cpus'])
    const bounds=resourceBounds[service]
    integer(resource.memoryMB,bounds.memoryMB[0],bounds.memoryMB[1],'memory_limit_out_of_range')
    decimal(resource.cpus,bounds.cpus[0],bounds.cpus[1],'cpu_limit_out_of_range')
  }
  if(!Array.isArray(config.dashboardPanels)||config.dashboardPanels.length>12)throw new Error('too_many_dashboard_panels')
  for(const panel of config.dashboardPanels) {
    if(!record(panel))throw new Error('invalid_dashboard_panel')
    onlyKeys(panel,['title','metric'])
    if(typeof panel.title!=='string'||panel.title.trim().length<1||panel.title.length>80||/[\u0000-\u001f\u007f]/u.test(panel.title))throw new Error('invalid_dashboard_title')
    if(typeof panel.metric!=='string'||!Object.hasOwn(SUPPORTED_DASHBOARD_METRICS,panel.metric))throw new Error('unsupported_dashboard_metric')
  }
  return config
}

function renderPrometheus(config:ManagedMonitoringConfig) {
  const interval=`${config.scrapeIntervalSeconds}s`
  return `global:\n  scrape_interval: ${interval}\n  evaluation_interval: ${interval}\n\nscrape_configs:\n  - job_name: prometheus\n    static_configs:\n      - targets: [prometheus:9090]\n  - job_name: node\n    static_configs:\n      - targets: [node-exporter:9100]\n  - job_name: api\n    metrics_path: /metrics\n    static_configs:\n      - targets: [api:3000]\n  - job_name: monitoring\n    metrics_path: /metrics\n    static_configs:\n      - targets: [observer:3100]\n`
}

function renderDashboard(config:ManagedMonitoringConfig) {
  const panels=config.dashboardPanels.map((panel,index)=>{
    const metric=SUPPORTED_DASHBOARD_METRICS[panel.metric]
    return {
      datasource:{type:'prometheus',uid:MANAGED_RELEASE.datasourceUid},
      fieldConfig:{defaults:{unit:metric.unit},overrides:[]},
      gridPos:{h:8,w:12,x:(index%2)*12,y:Math.floor(index/2)*8},
      id:index+1,
      targets:[{expr:metric.query,legendFormat:metric.title,refId:'A'}],
      title:panel.title.trim(),
      type:'timeseries',
    }
  })
  return `${JSON.stringify({annotations:{list:[]},editable:false,graphTooltip:0,panels,refresh:'30s',schemaVersion:39,tags:['observer','managed'],time:{from:'now-24h',to:'now'},title:'Observer managed metrics',uid:'observer-managed',version:1},null,2)}\n`
}

function renderComposeOverride(config:ManagedMonitoringConfig) {
  const p=config.resources.prometheus
  const g=config.resources.grafana
  const n=config.resources['node-exporter']
  const o=config.resources.observer
  return `services:\n  prometheus:\n    command:\n      - --config.file=/etc/prometheus/managed/prometheus.yml\n      - --storage.tsdb.path=/prometheus\n      - --storage.tsdb.retention.time=${config.retentionDays}d\n      - --storage.tsdb.retention.size=${config.retentionSizeGB}GB\n      - --web.enable-lifecycle\n    mem_limit: ${p.memoryMB}m\n    cpus: ${p.cpus.toFixed(2)}\n  grafana:\n    mem_limit: ${g.memoryMB}m\n    cpus: ${g.cpus.toFixed(2)}\n  node-exporter:\n    mem_limit: ${n.memoryMB}m\n    cpus: ${n.cpus.toFixed(2)}\n  observer:\n    mem_limit: ${o.memoryMB}m\n    cpus: ${o.cpus.toFixed(2)}\n`
}

export function renderManagedFiles(input: ManagedMonitoringConfig): Record<typeof MANAGED_CONFIG_PATHS[number],string> {
  const config=validateConfig(input)
  return {
    'monitoring-managed/prometheus.yml':renderPrometheus(config),
    'monitoring-managed/grafana/dashboards/observer-managed.json':renderDashboard(config),
    'monitoring-managed/compose.observer-managed.yml':renderComposeOverride(config),
  }
}

function diffFiles(before:Record<string,string>,after:Record<string,string>) {
  const lines:string[]=[]
  for(const path of MANAGED_CONFIG_PATHS) {
    const oldContent=before[path]??''
    const newContent=after[path]
    if(newContent===undefined)throw new Error('managed_config_file_missing')
    if(oldContent===newContent)continue
    lines.push(`--- ${path} active`,`+++ ${path} proposed`,...oldContent.trimEnd().split('\n').map((line)=>`-${line}`),...newContent.trimEnd().split('\n').map((line)=>`+${line}`))
  }
  const diff=lines.join('\n')
  if(diff.length>20000)throw new Error('config_diff_too_large')
  return diff
}

export function prepareMonitoringConfig(input:{current:ManagedMonitoringConfig;patch:MonitoringConfigPatch}) {
  if(!record(input.current)||!record(input.patch))throw new Error('invalid_config_arguments')
  onlyKeys(input.patch,['scrapeIntervalSeconds','retentionDays','retentionSizeGB','resources','addDashboardPanel'])
  const current=validateConfig(structuredClone(input.current))
  const next=structuredClone(current)
  if(input.patch.scrapeIntervalSeconds!==undefined)next.scrapeIntervalSeconds=integer(input.patch.scrapeIntervalSeconds,15,300,'scrape_interval_out_of_range')
  if(input.patch.retentionDays!==undefined)next.retentionDays=integer(input.patch.retentionDays,1,30,'retention_days_out_of_range')
  if(input.patch.retentionSizeGB!==undefined)next.retentionSizeGB=integer(input.patch.retentionSizeGB,1,10,'retention_size_out_of_range')
  if(input.patch.resources!==undefined) {
    if(!record(input.patch.resources))throw new Error('invalid_resources')
    onlyKeys(input.patch.resources,services)
    for(const [name,patch] of Object.entries(input.patch.resources)) {
      if(!record(patch))throw new Error('invalid_resources')
      onlyKeys(patch,['memoryMB','cpus'])
      const service=name as ManagedService
      next.resources[service]={...next.resources[service],...patch}
    }
  }
  if(input.patch.addDashboardPanel!==undefined) {
    const panel=input.patch.addDashboardPanel
    if(!record(panel))throw new Error('invalid_dashboard_panel')
    onlyKeys(panel,['title','metric'])
    next.dashboardPanels.push(panel as ManagedMonitoringConfig['dashboardPanels'][number])
  }
  validateConfig(next)
  const files=renderManagedFiles(next)
  const previousFiles=renderManagedFiles(current)
  const diff=diffFiles(previousFiles,files)
  return {
    config:next,
    files,
    diff,
    checks:[
      'Пути файлов выбраны из локального allowlist.',
      'Prometheus targets и metrics path закреплены политикой релиза.',
      'Datasource и PromQL выбираются из фиксированного списка.',
      'Compose override содержит только лимиты ресурсов и retention у Prometheus.',
      'Образы, секреты, сети, volumes и прикладные сервисы недоступны для изменения.',
    ],
    consequences:'После отдельного подтверждения будет обновлён конфиг мониторинга и перезапущены затронутые контейнеры; тома с метриками и данными сохраняются.',
    paths:[...MANAGED_CONFIG_PATHS],
  }
}
