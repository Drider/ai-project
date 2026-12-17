import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { DEFAULT_MONITORING_CONFIG } from './configs.ts'
import { createControlToolExecutor } from './tools.ts'
import { openControlRepository } from './repository.ts'
import { renderManagedFiles } from './configs.ts'

const dirs:string[]=[]
afterEach(()=>{for(const dir of dirs.splice(0))rmSync(dir,{recursive:true,force:true})})

function setup(){
  const dir=mkdtempSync(join(tmpdir(),'observer-control-tools-'));dirs.push(dir)
  const repository=openControlRepository(join(dir,'control.sqlite'))
  const tools=createControlToolExecutor({repository,ownerId:'10',chatId:'20',taskId:'task-1',readConfig:async()=>({config:DEFAULT_MONITORING_CONFIG,files:renderManagedFiles(DEFAULT_MONITORING_CONFIG),baseRevision:'revision-1'})})
  return {repository,tools}
}

describe('restricted control tools',()=>{
  it('prepares an artifact but never confirms or applies it',async()=>{
    const {repository,tools}=setup()
    const result=await tools.execute('prepare_monitoring_config',{scrapeIntervalSeconds:60},AbortSignal.timeout(1000)) as {prepared:boolean;changeId:string;requiresOwnerConfirmation:boolean;diff:string}
    expect(result).toMatchObject({prepared:true,requiresOwnerConfirmation:true})
    expect(result.diff).toContain('+  scrape_interval: 60s')
    expect(repository.get(result.changeId)?.state).toBe('awaiting_confirmation')
    repository.close()
  })

  it('returns the active revision and rejects arbitrary file or query arguments',async()=>{
    const {repository,tools}=setup()
    await expect(tools.execute('get_monitoring_config',{},AbortSignal.timeout(1000))).resolves.toMatchObject({baseRevision:'revision-1'})
    await expect(tools.execute('prepare_monitoring_config',{path:'../../.env'},AbortSignal.timeout(1000))).rejects.toThrow('unsupported_config_field')
    await expect(tools.execute('prepare_monitoring_config',{addDashboardPanel:{title:'bad',metric:'up or vector(1)'}},AbortSignal.timeout(1000))).rejects.toThrow('unsupported_dashboard_metric')
    repository.close()
  })

  it('only reads changes owned by the active task',async()=>{
    const {repository,tools}=setup()
    const result=await tools.execute('prepare_monitoring_config',{retentionDays:20},AbortSignal.timeout(1000)) as {changeId:string}
    await expect(tools.execute('get_control_change',{changeId:result.changeId},AbortSignal.timeout(1000))).resolves.toMatchObject({id:result.changeId,state:'awaiting_confirmation'})
    const other=createControlToolExecutor({repository,ownerId:'10',chatId:'20',taskId:'another-task',readConfig:async()=>({config:DEFAULT_MONITORING_CONFIG,files:renderManagedFiles(DEFAULT_MONITORING_CONFIG),baseRevision:'revision-1'})})
    await expect(other.execute('get_control_change',{changeId:result.changeId},AbortSignal.timeout(1000))).rejects.toThrow('change_not_found')
    repository.close()
  })

  it('prepares a fixed monitoring deployment proposal without queuing it',async()=>{
    const {repository,tools}=setup()
    const result=await tools.execute('propose_monitoring_deployment',{},AbortSignal.timeout(1000)) as {prepared:boolean;changeId:string;requiresOwnerConfirmation:boolean;diff:string}
    expect(result).toMatchObject({prepared:true,requiresOwnerConfirmation:true})
    expect(result.diff).toContain('Prometheus prom/prometheus:v3.10.0')
    expect(repository.get(result.changeId)).toMatchObject({kind:'deploy',state:'awaiting_confirmation'})
    await expect(tools.execute('propose_monitoring_deployment',{services:['api']},AbortSignal.timeout(1000))).rejects.toThrow('invalid_tool_arguments')
    repository.close()
  })
})
