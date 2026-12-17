import { describe, expect, it } from 'vitest'
import { validateObserverSetting } from './setting-validation.ts'

describe('monitoring setting changes', () => {
  it('accepts supported values only', () => {
    expect(() => validateObserverSetting('budgetRub', 700)).not.toThrow()
    expect(() => validateObserverSetting('captureRaw', true)).not.toThrow()
    expect(() => validateObserverSetting('reportTime', '09:30')).not.toThrow()
  })

  it('rejects unknown settings, invalid types, and values outside server bounds', () => {
    for (const [key, value] of [['budgetRub', 0], ['errorRatePercent', 101], ['minimumCalls', 10001], ['reportTime', '25:70'], ['unrestricted', true]] as const) {
      expect(() => validateObserverSetting(key, value)).toThrow('setting_out_of_range')
    }
  })
})
