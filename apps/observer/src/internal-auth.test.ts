import {describe,expect,it} from 'vitest'
import {internalTokenFor} from './internal-auth.ts'

describe('separate Monitoring API credentials',()=>{
  const tokens={legacy:'legacy',read:'read',ingest:'ingest',settings:'settings',control:'control'}
  it('selects a dedicated token by route and method',()=>{
    expect(internalTokenFor('/internal/summary','GET',tokens)).toBe('read')
    expect(internalTokenFor('/internal/events','POST',tokens)).toBe('ingest')
    expect(internalTokenFor('/internal/settings','PUT',tokens)).toBe('settings')
    expect(internalTokenFor('/internal/control/jobs','GET',tokens)).toBe('control')
  })
  it('does not let read or ingest credentials authorize settings writes',()=>{
    const split={read:'read-only',ingest:'producer-only'}
    expect(internalTokenFor('/internal/settings','PUT',split)).toBeUndefined()
    expect(internalTokenFor('/internal/summary','POST',split)).toBeUndefined()
  })
  it('supports the legacy shared token while a deployment rotates credentials',()=>{
    const legacy={legacy:'legacy-key'}
    expect(internalTokenFor('/internal/summary','GET',legacy)).toBe('legacy-key')
    expect(internalTokenFor('/internal/events','POST',legacy)).toBe('legacy-key')
    expect(internalTokenFor('/internal/settings','PUT',legacy)).toBe('legacy-key')
    expect(internalTokenFor('/internal/control/jobs','GET',legacy)).toBeUndefined()
  })
})
