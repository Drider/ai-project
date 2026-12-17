import type { ObserverToolDefinition } from '../model.ts'
import { prepareMonitoringConfigChange, prepareMonitoringDeployment } from './actions.ts'
import { readActiveManagedConfig } from './config-reader.ts'
import { SUPPORTED_DASHBOARD_METRICS } from './policy.ts'
import type { openControlRepository } from './repository.ts'

type Repository=ReturnType<typeof openControlRepository>
const configPatchSchema={
  type:'object',additionalProperties:false,
  properties:{
    scrapeIntervalSeconds:{type:'integer',minimum:15,maximum:300},
    retentionDays:{type:'integer',minimum:1,maximum:30},
    retentionSizeGB:{type:'integer',minimum:1,maximum:10},
    resources:{type:'object',additionalProperties:false,properties:{
      prometheus:{type:'object',additionalProperties:false,properties:{memoryMB:{type:'integer',minimum:256,maximum:4096},cpus:{type:'number',minimum:0.25,maximum:4}}},
      grafana:{type:'object',additionalProperties:false,properties:{memoryMB:{type:'integer',minimum:256,maximum:4096},cpus:{type:'number',minimum:0.25,maximum:4}}},
      'node-exporter':{type:'object',additionalProperties:false,properties:{memoryMB:{type:'integer',minimum:32,maximum:512},cpus:{type:'number',minimum:0.05,maximum:1}}},
      observer:{type:'object',additionalProperties:false,properties:{memoryMB:{type:'integer',minimum:128,maximum:2048},cpus:{type:'number',minimum:0.1,maximum:2}}},
    }},
    addDashboardPanel:{type:'object',additionalProperties:false,properties:{title:{type:'string',minLength:1,maxLength:80},metric:{type:'string',enum:Object.keys(SUPPORTED_DASHBOARD_METRICS)}},required:['title','metric']},
  },
}

export const controlTools:ObserverToolDefinition[]=[
  {type:'function',function:{name:'get_monitoring_config',description:'Прочитай действующую конфигурацию мониторинга и её ревизию. Верни только конфигурацию из фиксированных управляемых файлов.',parameters:{type:'object',properties:{},additionalProperties:false}}},
  {type:'function',function:{name:'prepare_monitoring_config',description:'Подготовь проверяемое изменение Prometheus scrape interval/retention, лимитов ресурсов Prometheus/Grafana/node-exporter/observer или dashboard панели. Создаёт diff и заявку на подтверждение, ничего не применяет.',parameters:configPatchSchema}},
  {type:'function',function:{name:'propose_monitoring_deployment',description:'Подготовь предложение развернуть или сверить управляемые Prometheus, Grafana и node-exporter по закреплённому manifest. Сам вызов ничего не запускает; требуется отдельное подтверждение владельца.',parameters:{type:'object',properties:{},additionalProperties:false}}},
  {type:'function',function:{name:'get_control_change',description:'Проверь состояние конкретного ранее созданного предложения. Не подтверждает и не применяет изменение.',parameters:{type:'object',properties:{changeId:{type:'string',format:'uuid'}},required:['changeId'],additionalProperties:false}}},
]

export function createControlToolExecutor(options:{repository:Repository;ownerId:string;chatId:string;taskId:string;readConfig?:typeof readActiveManagedConfig}) {
  async function execute(name:string,args:unknown,signal:AbortSignal):Promise<unknown> {
    if(signal.aborted)throw new Error('tool_cancelled')
    if(!args||typeof args!=='object'||Array.isArray(args))throw new Error('invalid_tool_arguments')
    const params=args as Record<string,unknown>
    if(name==='get_monitoring_config') {
      if(Object.keys(params).length)throw new Error('invalid_tool_arguments')
      const active=await (options.readConfig??readActiveManagedConfig)()
      return {config:active.config,baseRevision:active.baseRevision,source:'mounted_read_only_files'}
    }
    if(name==='get_control_change') {
      if(Object.keys(params).length!==1||typeof params.changeId!=='string'||!/^[0-9a-f-]{36}$/iu.test(params.changeId))throw new Error('invalid_tool_arguments')
      const change=options.repository.get(params.changeId)
      if(!change||change.ownerId!==options.ownerId||change.chatId!==options.chatId||change.taskId!==options.taskId)throw new Error('change_not_found')
      return {id:change.id,kind:change.kind,state:change.state,artifactHash:change.artifactHash,createdAt:change.createdAt,expiresAt:change.expiresAt,result:change.result}
    }
    if(name==='propose_monitoring_deployment') {
      if(Object.keys(params).length)throw new Error('invalid_tool_arguments')
      const active=await (options.readConfig??readActiveManagedConfig)()
      const change=prepareMonitoringDeployment({repository:options.repository,baseRevision:active.baseRevision,ownerId:options.ownerId,chatId:options.chatId,taskId:options.taskId})
      return {prepared:true,changeId:change.id,artifactHash:change.artifactHash,baseRevision:change.baseRevision,diff:change.diff,checks:change.checks,consequences:change.consequences,requiresOwnerConfirmation:true}
    }
    if(name!=='prepare_monitoring_config')throw new Error('unknown_tool')
    const active=await (options.readConfig??readActiveManagedConfig)()
    const change=prepareMonitoringConfigChange({repository:options.repository,current:active.config,patch:params,baseRevision:active.baseRevision,ownerId:options.ownerId,chatId:options.chatId,taskId:options.taskId})
    return {prepared:true,changeId:change.id,artifactHash:change.artifactHash,baseRevision:change.baseRevision,diff:change.diff,checks:change.checks,consequences:change.consequences,requiresOwnerConfirmation:true}
  }
  return {definitions:controlTools,execute}
}
