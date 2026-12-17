import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { assertConfirmedSettingChange, cancelChange, confirmChange, prepareChange, prepareSettingChange, rejectChange } from './actions.ts'
import { openControlRepository } from './repository.ts'

const dirs: string[] = []
function repository() {
  const dir=mkdtempSync(join(tmpdir(),'observer-control-'))
  dirs.push(dir)
  return { dir, repo:openControlRepository(join(dir,'control.sqlite')) }
}
afterEach(()=>{for(const dir of dirs.splice(0))rmSync(dir,{recursive:true,force:true})})

describe('confirmed control changes',()=>{
  it('only applies a setting after the owner confirms the exact current revision',async()=>{
    const {repo}=repository()
    const change=prepareSettingChange({repository:repo,key:'budgetRub',value:700,baseRevision:'7',ownerId:'10',chatId:'20',taskId:'task-1',now:new Date('2026-12-18T10:00:00Z')})
    expect(change.state).toBe('awaiting_confirmation')
    const apply=vi.fn(async()=>{})
    const result=await confirmChange({repository:repo,id:change.id,ownerId:'10',chatId:'20',currentRevision:'7',applySetting:apply,now:new Date('2026-12-18T10:01:00Z')})
    expect(apply).toHaveBeenCalledWith('budgetRub',700,change.id,'7')
    expect(result.state).toBe('succeeded')
    expect(()=>repo.confirm({id:change.id,ownerId:'10',chatId:'20',baseRevision:'7'})).toThrow('change_not_pending')
    repo.close()
  })

  it('rejects expired, foreign, stale, and repeated confirmations',()=>{
    const {repo}=repository()
    const createdAt=new Date('2026-12-18T10:00:00Z')
    const change=prepareSettingChange({repository:repo,key:'budgetRub',value:700,baseRevision:'7',ownerId:'10',chatId:'20',now:createdAt})
    expect(()=>repo.confirm({id:change.id,ownerId:'10',chatId:'20',baseRevision:'8',now:new Date('2026-12-18T10:01:00Z')})).toThrow('change_revision_conflict')
    expect(()=>repo.confirm({id:change.id,ownerId:'11',chatId:'20',baseRevision:'7',now:new Date('2026-12-18T10:01:00Z')})).toThrow('change_forbidden')
    expect(()=>repo.confirm({id:change.id,ownerId:'10',chatId:'20',baseRevision:'7',now:new Date('2026-12-18T10:16:00Z')})).toThrow('change_expired')
    expect(repo.get(change.id)?.state).toBe('expired')
    repo.close()
  })

  it('binds immutable payload and hash to an explicit change card',()=>{
    const {dir,repo}=repository()
    const change=prepareChange({repository:repo,kind:'monitoring_config',baseRevision:'rev-1',payload:{scrapeIntervalSeconds:30},diff:'scrape interval 15s → 30s',checks:['range 15..120'],consequences:'Prometheus scrapes less often.',ownerId:'10',chatId:'20'})
    const tamper=new Database(join(dir,'control.sqlite'))
    tamper.prepare('UPDATE control_changes SET payload_json=? WHERE id=?').run('{"scrapeIntervalSeconds":60}',change.id)
    expect(()=>repo.confirm({id:change.id,ownerId:'10',chatId:'20',baseRevision:'rev-1'})).toThrow('change_artifact_tampered')
    repo.close()
    tamper.close()
  })

  it('requires an owner rejection and does not apply the proposed setting',()=>{
    const {repo}=repository()
    const change=prepareSettingChange({repository:repo,key:'captureRaw',value:true,baseRevision:'1',ownerId:'10',chatId:'20'})
    expect(change.consequences).toContain('7 дней')
    expect(()=>rejectChange({repository:repo,id:change.id,ownerId:'10',chatId:'21'})).toThrow('change_forbidden')
    expect(rejectChange({repository:repo,id:change.id,ownerId:'10',chatId:'20'}).state).toBe('rejected')
    repo.close()
  })

  it('lets the owner cancel a queued job only before the controller claims it',()=>{
    const {repo}=repository()
    const change=prepareChange({repository:repo,kind:'monitoring_config',baseRevision:'rev-1',payload:{scrapeIntervalSeconds:60},diff:'scrape interval',checks:['valid'],consequences:'reload',ownerId:'10',chatId:'20'})
    repo.confirm({id:change.id,ownerId:'10',chatId:'20',baseRevision:'rev-1'})
    expect(cancelChange({repository:repo,id:change.id,ownerId:'10',chatId:'20'}).state).toBe('cancelled')
    expect(repo.runnable()).toHaveLength(0)
    repo.close()
  })

  it('refuses cancellation after the controller starts a job',()=>{
    const {repo}=repository()
    const change=prepareChange({repository:repo,kind:'monitoring_config',baseRevision:'rev-1',payload:{scrapeIntervalSeconds:60},diff:'scrape interval',checks:['valid'],consequences:'reload',ownerId:'10',chatId:'20'})
    repo.confirm({id:change.id,ownerId:'10',chatId:'20',baseRevision:'rev-1'})
    repo.claim(change.id,'gde-vps-control')
    expect(()=>cancelChange({repository:repo,id:change.id,ownerId:'10',chatId:'20'})).toThrow('change_cannot_be_cancelled')
    repo.close()
  })

  it('fails the proposal when the confirmed setting executor reports an error',async()=>{
    const {repo}=repository()
    const change=prepareSettingChange({repository:repo,key:'budgetRub',value:700,baseRevision:'1',ownerId:'10',chatId:'20'})
    await expect(confirmChange({repository:repo,id:change.id,ownerId:'10',chatId:'20',currentRevision:'1',applySetting:async()=>{throw new Error('api_unavailable')}})).rejects.toThrow('api_unavailable')
    expect(repo.get(change.id)?.state).toBe('failed')
    repo.close()
  })

  it('does not authorize a direct settings write with the old bearer token alone',()=>{
    const {repo}=repository()
    const change=prepareSettingChange({repository:repo,key:'budgetRub',value:700,baseRevision:'1',ownerId:'10',chatId:'20'})
    expect(()=>assertConfirmedSettingChange({change,ownerId:'10',chatId:'20',currentRevision:'1',key:'budgetRub',value:700})).toThrow('change_confirmation_required')
    const queued=repo.confirm({id:change.id,ownerId:'10',chatId:'20',baseRevision:'1'})
    expect(()=>assertConfirmedSettingChange({change:queued,ownerId:'10',chatId:'20',currentRevision:'1',key:'budgetRub',value:700})).toThrow('change_confirmation_required')
    const running=repo.transition({id:change.id,from:'queued',to:'running'})
    expect(()=>assertConfirmedSettingChange({change:running,ownerId:'11',chatId:'20',currentRevision:'1',key:'budgetRub',value:700})).toThrow('change_confirmation_required')
    expect(()=>assertConfirmedSettingChange({change:running,ownerId:'10',chatId:'20',currentRevision:'2',key:'budgetRub',value:700})).toThrow('change_revision_conflict')
    expect(()=>assertConfirmedSettingChange({change:running,ownerId:'10',chatId:'20',currentRevision:'1',key:'budgetRub',value:701})).toThrow('change_confirmation_required')
    expect(()=>assertConfirmedSettingChange({change:running,ownerId:'10',chatId:'20',currentRevision:'1',key:'budgetRub',value:700})).not.toThrow()
    repo.close()
  })

  it('claims a confirmed config job idempotently and keeps it bound to one executor',()=>{
    const {repo}=repository()
    const change=prepareChange({repository:repo,kind:'monitoring_config',baseRevision:'rev-1',payload:{scrapeIntervalSeconds:60},diff:'scrape interval',checks:['valid'],consequences:'reload',ownerId:'10',chatId:'20'})
    const queued=repo.confirm({id:change.id,ownerId:'10',chatId:'20',baseRevision:'rev-1'})
    expect(queued.state).toBe('queued')
    expect(repo.runnable()).toHaveLength(1)
    const claimed=repo.claim(change.id,'vps-control-1')
    expect(claimed).toMatchObject({state:'running',executorId:'vps-control-1'})
    expect(repo.claim(change.id,'vps-control-1')).toMatchObject({state:'running',executorId:'vps-control-1'})
    expect(()=>repo.claim(change.id,'another-vps')).toThrow('change_not_runnable')
    expect(repo.complete({id:change.id,executorId:'vps-control-1',state:'succeeded',result:{revision:'rev-2'}})).toMatchObject({state:'succeeded',result:{revision:'rev-2'}})
    expect(repo.complete({id:change.id,executorId:'vps-control-1',state:'succeeded',result:{revision:'rev-2'}})).toMatchObject({state:'succeeded'})
    repo.close()
  })
})
