import { describe, expect, it, vi } from 'vitest'
import { isCapabilitiesQuestion, isClearlyOutsideObserverScope, isMonitoringChangeRequest, needsPeriodClarification, OBSERVER_CAPABILITIES, OBSERVER_NO_EVIDENCE_REPLY, OBSERVER_NO_PROPOSAL_REPLY, OBSERVER_PERIOD_CLARIFICATION, OBSERVER_UNSUPPORTED_REPLY, runObserverQuestion, type ObserverModel } from './agent.ts'
import type { ObserverMessage, ObserverToolDefinition } from './model.ts'

function assistantCall(id: string, name: string, args: string): ObserverMessage {
  return { role: 'assistant', content: null, tool_calls: [{ id, type: 'function', function: { name, arguments: args } }] }
}

describe('observer tool loop', () => {
  it('runs two tools in sequence and returns the model answer', async () => {
    const complete = vi.fn<ObserverModel['complete']>()
      .mockResolvedValueOnce({ message: assistantCall('call-1', 'get_errors', '{}'), usage: { inputTokens: 1, outputTokens: 1, costRub: null }, model: 'deepseek/deepseek-v4.1-flash-1214' })
      .mockResolvedValueOnce({ message: assistantCall('call-2', 'get_trace', '{}'), usage: { inputTokens: 1, outputTokens: 1, costRub: null }, model: 'deepseek/deepseek-v4.1-flash-1214' })
      .mockResolvedValueOnce({ message: { role: 'assistant', content: 'Трасса подтверждает ошибку инструмента.' }, usage: { inputTokens: 1, outputTokens: 1, costRub: null }, model: 'deepseek/deepseek-v4.1-flash-1214' })
    const execute = vi.fn(async (name: string) => ({ name }))
    const result = await runObserverQuestion({ question: 'Почему запрос завершился ошибкой за последний час?', model: { complete }, tools: { definitions: [], execute } })

    expect(execute.mock.calls.map(([name]) => name)).toEqual(['get_errors', 'get_trace'])
    expect(complete).toHaveBeenCalledTimes(3)
    expect(result).toMatchObject({ text: 'Трасса подтверждает ошибку инструмента.', modelCalls: 3, toolCalls: 2 })
    expect(result.traceId).toBeTruthy()
    expect(complete.mock.calls[1]?.[0].messages.find((message) => message.role === 'tool')).toMatchObject({ role: 'tool', tool_call_id: 'call-1' })
  })

  it('passes tool errors to the model instead of inventing a result', async () => {
    const complete = vi.fn<ObserverModel['complete']>()
      .mockResolvedValueOnce({ message: assistantCall('call-1', 'get_summary', '{}'), usage: { inputTokens: null, outputTokens: null, costRub: null }, model: 'deepseek/deepseek-v4.1-flash-1214' })
      .mockResolvedValueOnce({ message: { role: 'assistant', content: 'Не удалось получить сводку: API мониторинга недоступен.' }, usage: { inputTokens: null, outputTokens: null, costRub: null }, model: 'deepseek/deepseek-v4.1-flash-1214' })
    const result = await runObserverQuestion({ question: 'Сколько ошибок за последний час?', model: { complete }, tools: { definitions: [], execute: vi.fn().mockRejectedValue(new Error('monitoring_api_http_503')) } })
    const toolResult = complete.mock.calls[1]?.[0].messages.find((message) => message.role === 'tool')

    expect(toolResult?.content).toContain('Инструмент не смог получить данные')
    expect(result.text).toContain('Не удалось получить подтверждённые данные')
  })

  it('stops when the tool budget is exhausted', async () => {
    const complete = vi.fn<ObserverModel['complete']>().mockResolvedValue({
      message: assistantCall('call-1', 'get_summary', '{}'), usage: { inputTokens: null, outputTokens: null, costRub: null }, model: 'deepseek/deepseek-v4.1-flash-1214',
    })
    const result = await runObserverQuestion({ question: 'Проверь состояние сервиса', model: { complete }, tools: { definitions: [], execute: vi.fn().mockResolvedValue(null) }, maxModelCalls: 2, maxToolCalls: 1 })
    expect(result.toolCalls).toBe(1)
    expect(result.modelCalls).toBe(2)
    expect(result.text).toContain('лимита')
  })

  it('rejects duplicate tool call ids before executing any action',async()=>{
    const complete=vi.fn<ObserverModel['complete']>().mockResolvedValueOnce({
      message:{role:'assistant',content:null,tool_calls:[
        {id:'same-id',type:'function',function:{name:'propose_settings_change',arguments:'{}'}},
        {id:'same-id',type:'function',function:{name:'propose_settings_change',arguments:'{}'}},
      ]},usage:{inputTokens:1,outputTokens:1,costRub:null},model:'deepseek/deepseek-v4.1-flash-1214',
    })
    const execute=vi.fn()
    const result=await runObserverQuestion({question:'измени порог',model:{complete},tools:{definitions:[],execute}})
    expect(execute).not.toHaveBeenCalled()
    expect(result.text.toLowerCase()).toContain('некорректный вызов')
  })

  it('recognizes capability questions and deterministic unsupported requests',()=>{
    expect(isCapabilitiesQuestion('Что ты умеешь делать?')).toBe(true)
    expect(OBSERVER_CAPABILITIES).toContain('логи/трассы')
    expect(isClearlyOutsideObserverScope('Напиши мне скрипт очистки файлов')).toBe(true)
    expect(OBSERVER_UNSUPPORTED_REPLY).toContain('Я не могу ответить')
    expect(isClearlyOutsideObserverScope('Покажи ошибки приложения')).toBe(false)
    expect(isClearlyOutsideObserverScope('Кто написал DeepSeek V4?')).toBe(true)
    expect(needsPeriodClarification('Сколько было ошибок?')).toBe(true)
    expect(needsPeriodClarification('Сколько было ошибок за последний час?')).toBe(false)
    expect(OBSERVER_PERIOD_CLARIFICATION).toContain('начала и окончания')
  })

  it('refuses out-of-domain questions before calling the model',async()=>{
    const complete=vi.fn<ObserverModel['complete']>()
    const execute=vi.fn()
    const result=await runObserverQuestion({question:'Кто написал DeepSeek V4?',model:{complete},tools:{definitions:[],execute}})
    expect(result.text).toBe(OBSERVER_UNSUPPORTED_REPLY)
    expect(complete).not.toHaveBeenCalled()
    expect(execute).not.toHaveBeenCalled()
  })

  it('asks for a missing period without calling the model or tools',async()=>{
    const complete=vi.fn<ObserverModel['complete']>()
    const execute=vi.fn()
    const result=await runObserverQuestion({question:'Сколько было ошибок?',model:{complete},tools:{definitions:[],execute}})
    expect(result.text).toBe(OBSERVER_PERIOD_CLARIFICATION)
    expect(result.modelCalls).toBe(0)
    expect(complete).not.toHaveBeenCalled()
    expect(execute).not.toHaveBeenCalled()
  })

  it('does not return a factual claim when the model skips a data tool',async()=>{
    const complete=vi.fn<ObserverModel['complete']>().mockResolvedValueOnce({message:{role:'assistant',content:'Ошибок было 12.'},usage:{inputTokens:1,outputTokens:1,costRub:null},model:'deepseek/deepseek-v4.1-flash-1214'})
    const result=await runObserverQuestion({question:'Сколько ошибок за последний час?',model:{complete},tools:{definitions:[],execute:vi.fn()}})
    expect(result.text).toBe(OBSERVER_NO_EVIDENCE_REPLY)
  })

  it('does not return a factual claim after the source tool fails',async()=>{
    const complete=vi.fn<ObserverModel['complete']>()
      .mockResolvedValueOnce({message:assistantCall('call-1','get_summary','{}'),usage:{inputTokens:1,outputTokens:1,costRub:null},model:'deepseek/deepseek-v4.1-flash-1214'})
      .mockResolvedValueOnce({message:{role:'assistant',content:'Расход составил 540 ₽.'},usage:{inputTokens:1,outputTokens:1,costRub:null},model:'deepseek/deepseek-v4.1-flash-1214'})
    const result=await runObserverQuestion({question:'Сколько потратили сегодня?',model:{complete},tools:{definitions:[],execute:vi.fn().mockRejectedValue(new Error('monitoring_api_http_503'))}})
    expect(result.text).toBe(OBSERVER_NO_EVIDENCE_REPLY)
  })

  it('does not claim a requested change when the model creates no proposal',async()=>{
    const complete=vi.fn<ObserverModel['complete']>().mockResolvedValueOnce({message:{role:'assistant',content:'Готово, бюджет изменён.'},usage:{inputTokens:1,outputTokens:1,costRub:null},model:'deepseek/deepseek-v4.1-flash-1214'})
    expect(isMonitoringChangeRequest('Поставь бюджет мониторинга на 700 рублей')).toBe(true)
    const result=await runObserverQuestion({question:'Поставь бюджет мониторинга на 700 рублей',model:{complete},tools:{definitions:[],execute:vi.fn()}})
    expect(result.text).toBe(OBSERVER_NO_PROPOSAL_REPLY)
  })

  it('reports proposal creation as awaiting owner confirmation regardless of model wording',async()=>{
    const complete=vi.fn<ObserverModel['complete']>()
      .mockResolvedValueOnce({message:assistantCall('call-1','prepare_monitoring_config','{}'),usage:{inputTokens:1,outputTokens:1,costRub:null},model:'deepseek/deepseek-v4.1-flash-1214'})
      .mockResolvedValueOnce({message:{role:'assistant',content:'Изменение уже применено.'},usage:{inputTokens:1,outputTokens:1,costRub:null},model:'deepseek/deepseek-v4.1-flash-1214'})
    const result=await runObserverQuestion({question:'Настрой monitoring scrape interval',model:{complete},tools:{definitions:[],execute:async()=>({prepared:true,requiresOwnerConfirmation:true,changeId:'change-1'})}})
    expect(result.text).toContain('ждёт подтверждения')
    expect(result.text).toContain('ещё не применено')
  })
})
