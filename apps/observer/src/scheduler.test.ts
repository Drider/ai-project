import { describe, expect, it } from 'vitest'
import { isDailyReportDue, isErrorRateAlert } from './scheduler.ts'

describe('Moscow daily report schedule', () => {
  it('uses the configured time in Europe/Moscow and catches up after restart', () => {
    expect(isDailyReportDue(new Date('2026-12-18T06:59:59.000Z'), '10:00')).toBe(false)
    expect(isDailyReportDue(new Date('2026-12-18T07:00:00.000Z'), '10:00')).toBe(true)
    expect(isDailyReportDue(new Date('2026-12-18T08:13:00.000Z'), '11:00')).toBe(true)
    expect(isDailyReportDue(new Date('2026-12-18T07:59:00.000Z'), '11:00')).toBe(false)
  })
})

describe('error rate threshold',()=>{
  it('uses every completed call in the window and enforces the minimum sample count',()=>{
    expect(isErrorRateAlert(25,5,20,10)).toBe(true)
    expect(isErrorRateAlert(20,2,20,10)).toBe(true)
    expect(isErrorRateAlert(19,19,20,10)).toBe(false)
    expect(isErrorRateAlert(25,2,20,10)).toBe(false)
  })
})
