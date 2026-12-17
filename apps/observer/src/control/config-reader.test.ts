import { mkdtemp, mkdir, writeFile, rm, symlink, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { DEFAULT_MONITORING_CONFIG, renderManagedFiles, prepareMonitoringConfig } from './configs.ts'
import { parseManagedFiles, readActiveManagedConfig } from './config-reader.ts'
import { MANAGED_CONFIG_PATHS } from './policy.ts'
import { hashArtifact } from './repository.ts'

const roots:string[]=[]
afterEach(async()=>{for(const root of roots.splice(0))await rm(root,{recursive:true,force:true})})

async function writeConfigRoot(config=DEFAULT_MONITORING_CONFIG) {
  const root=await mkdtemp(join(tmpdir(),'observer-config-'))
  roots.push(root)
  const files=renderManagedFiles(config)
  for(const path of MANAGED_CONFIG_PATHS) {
    const target=join(root,...path.split('/'))
    await mkdir(join(target,'..'),{recursive:true})
    await writeFile(target,files[path])
  }
  return {root,files}
}

describe('active monitoring config reader',()=>{
  it('keeps TypeScript and VPS controller seed renderers byte-for-byte compatible',async()=>{
    const root=resolve(process.cwd(),'../../deploy')
    const files=Object.fromEntries(await Promise.all(MANAGED_CONFIG_PATHS.map(async(path)=>[path,await readFile(join(root,...path.split('/')),'utf8')]))) as Record<typeof MANAGED_CONFIG_PATHS[number],string>
    expect(files).toEqual(renderManagedFiles(DEFAULT_MONITORING_CONFIG))
    expect(hashArtifact(files)).toBe('39b007d564a535b694cd0901f86d154816e7bfc0c0df763363279a0ba771b261')
  })

  it('reads only the canonical files and returns a stable revision',async()=>{
    const {root,files}=await writeConfigRoot()
    const result=await readActiveManagedConfig(root)
    expect(result.config).toEqual(DEFAULT_MONITORING_CONFIG)
    expect(parseManagedFiles(files).baseRevision).toBe(result.baseRevision)
  })

  it('reads the generated active revision after managed settings change',async()=>{
    const prepared=prepareMonitoringConfig({current:DEFAULT_MONITORING_CONFIG,patch:{scrapeIntervalSeconds:60,resources:{observer:{memoryMB:512,cpus:0.5}},addDashboardPanel:{title:'CPU',metric:'host_cpu_percent'}}})
    const {root}=await writeConfigRoot(prepared.config)
    expect((await readActiveManagedConfig(root)).config).toEqual(prepared.config)
  })

  it('fails closed on a target drift or extra YAML field',async()=>{
    const {files}=await writeConfigRoot()
    const tampered={...files,'monitoring-managed/prometheus.yml':files['monitoring-managed/prometheus.yml'].replace('api:3000','evil.example:443')}
    expect(()=>parseManagedFiles(tampered)).toThrow('managed_config_policy_mismatch')
    const extra={...files,'monitoring-managed/compose.observer-managed.yml':`${files['monitoring-managed/compose.observer-managed.yml']}  observer:\n    privileged: true\n`}
    expect(()=>parseManagedFiles(extra)).toThrow()
  })

  it('rejects symlinks in managed directory components',async()=>{
    const root=await mkdtemp(join(tmpdir(),'observer-symlink-root-'))
    const outside=await mkdtemp(join(tmpdir(),'observer-symlink-target-'))
    roots.push(root,outside)
    await symlink(outside,join(root,'monitoring-managed'))
    await expect(readActiveManagedConfig(root)).rejects.toThrow('managed_config_file_unsafe')
  })
})
