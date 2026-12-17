import { lstat, readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { hashArtifact } from './repository.ts'
import { renderManagedFiles, type ManagedMonitoringConfig, DEFAULT_MONITORING_CONFIG } from './configs.ts'
import { MANAGED_CONFIG_PATHS, SUPPORTED_DASHBOARD_METRICS } from './policy.ts'

function parseInteger(text:string,pattern:RegExp,code:string) {
  const match=text.match(pattern)
  const value=Number(match?.[1])
  if(!match||!Number.isSafeInteger(value))throw new Error(code)
  return value
}
function parseDecimal(text:string,pattern:RegExp,code:string) {
  const match=text.match(pattern)
  const value=Number(match?.[1])
  if(!match||!Number.isFinite(value))throw new Error(code)
  return value
}

export function parseManagedFiles(files:Record<typeof MANAGED_CONFIG_PATHS[number],string>) {
  const interval=parseInteger(files['monitoring-managed/prometheus.yml'],/^  scrape_interval: (\d+)s$/mu,'managed_prometheus_config_drift')
  const evaluation=parseInteger(files['monitoring-managed/prometheus.yml'],/^  evaluation_interval: (\d+)s$/mu,'managed_prometheus_config_drift')
  const retentionDays=parseInteger(files['monitoring-managed/compose.observer-managed.yml'],/^      - --storage\.tsdb\.retention\.time=(\d+)d$/mu,'managed_compose_config_drift')
  const retentionSizeGB=parseInteger(files['monitoring-managed/compose.observer-managed.yml'],/^      - --storage\.tsdb\.retention\.size=(\d+)GB$/mu,'managed_compose_config_drift')
  const resources=structuredClone(DEFAULT_MONITORING_CONFIG.resources)
  for(const service of ['prometheus','grafana','node-exporter','observer'] as const) {
    const start=files['monitoring-managed/compose.observer-managed.yml'].indexOf(`  ${service}:\n`)
    if(start<0)throw new Error('managed_compose_config_drift')
    const tail=files['monitoring-managed/compose.observer-managed.yml'].slice(start)
    const nextService=tail.slice(1).search(/\n  [a-z][a-z-]*:\n/u)
    const block=nextService<0?tail:tail.slice(0,nextService+1)
    resources[service]={
      memoryMB:parseInteger(block,/^    mem_limit: (\d+)m$/mu,'managed_compose_config_drift'),
      cpus:parseDecimal(block,/^    cpus: ([0-9]+\.[0-9]{2})$/mu,'managed_compose_config_drift'),
    }
  }
  const dashboard=JSON.parse(files['monitoring-managed/grafana/dashboards/observer-managed.json']) as {panels?:unknown}
  if(!Array.isArray(dashboard.panels)||dashboard.panels.length>12)throw new Error('managed_dashboard_config_drift')
  const dashboardPanels=dashboard.panels.map((entry)=>{
    if(!entry||typeof entry!=='object'||Array.isArray(entry))throw new Error('managed_dashboard_config_drift')
    const panel=entry as {title?:unknown;targets?:unknown}
    if(typeof panel.title!=='string'||!Array.isArray(panel.targets)||!panel.targets[0]||typeof panel.targets[0]!=='object')throw new Error('managed_dashboard_config_drift')
    const expr=(panel.targets[0] as {expr?:unknown}).expr
    const metric=Object.entries(SUPPORTED_DASHBOARD_METRICS).find(([,candidate])=>candidate.query===expr)?.[0]
    if(!metric)throw new Error('managed_dashboard_config_drift')
    return {title:panel.title,metric:metric as keyof typeof SUPPORTED_DASHBOARD_METRICS}
  })
  if(evaluation!==interval)throw new Error('managed_prometheus_config_drift')
  const config:ManagedMonitoringConfig={scrapeIntervalSeconds:interval,retentionDays,retentionSizeGB,resources,dashboardPanels}
  const rendered=renderManagedFiles(config)
  for(const path of MANAGED_CONFIG_PATHS)if(rendered[path]!==files[path])throw new Error('managed_config_policy_mismatch')
  return {config,files,baseRevision:hashArtifact(files)}
}

export async function readActiveManagedConfig(configRoot=process.env.OBSERVER_CONFIG_DIR??'/etc/gde') {
  const contents=await Promise.all(MANAGED_CONFIG_PATHS.map(async(path)=>{
    let current=resolve(configRoot)
    const rootMetadata=await lstat(current)
    if(rootMetadata.isSymbolicLink()||!rootMetadata.isDirectory())throw new Error('managed_config_file_unsafe')
    const parts=path.split('/')
    for(let index=0;index<parts.length;index++) {
      current=join(current,parts[index]!)
      const metadata=await lstat(current)
      if(metadata.isSymbolicLink()||(index<parts.length-1&&!metadata.isDirectory())||(index===parts.length-1&&!metadata.isFile()))throw new Error('managed_config_file_unsafe')
    }
    const metadata=await lstat(current)
    if(metadata.size>256*1024)throw new Error('managed_config_file_too_large')
    return readFile(current,'utf8')
  }))
  const files=Object.fromEntries(MANAGED_CONFIG_PATHS.map((path,index)=>[path,contents[index]])) as Record<typeof MANAGED_CONFIG_PATHS[number],string>
  return parseManagedFiles(files)
}
