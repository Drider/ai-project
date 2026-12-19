import { describe, expect, it } from 'vitest'
import { formatListSection } from './format.ts'

describe('Telegram report formatting',()=>{
  it('puts every value on its own bullet line',()=>{
    expect(formatListSection('Итоги',['Вызовы: 12','Ошибки: 2'])).toBe('Итоги\n• Вызовы: 12\n• Ошибки: 2')
  })

  it('shows an explicit bullet when a section has no data',()=>{
    expect(formatListSection('Инструменты',[],'вызовов нет')).toBe('Инструменты\n• вызовов нет')
  })
})
