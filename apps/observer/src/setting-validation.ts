const bounds: Record<string, [number, number]> = {
  budgetRub: [1, 100000],
  consecutiveFailures: [1, 20],
  errorRatePercent: [1, 100],
  errorWindowMinutes: [1, 60],
  minimumCalls: [1, 10000],
}

export function validateObserverSetting(key: string, value: number | boolean | string) {
  if (key === 'reportTime') {
    if (typeof value !== 'string' || !/^(?:[01]\d|2[0-3]):[0-5]\d$/u.test(value)) throw new Error('setting_out_of_range')
    return
  }
  if (key === 'captureContent' || key === 'captureRaw') {
    if (typeof value !== 'boolean') throw new Error('setting_out_of_range')
    return
  }
  const limits = bounds[key]
  if (!limits || typeof value !== 'number' || !Number.isFinite(value) || value < limits[0] || value > limits[1]) throw new Error('setting_out_of_range')
}
