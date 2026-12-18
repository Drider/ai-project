import type { openTelemetryStore } from './store.ts'
import { notifyOwner } from './telegram.ts'

type Store=ReturnType<typeof openTelemetryStore>
const serviceURL=process.env.SERVICE_HEALTH_URL??'http://api:3000/api/health'
function settings(store:Store) {
  return {
    budgetRub:Number(store.getSetting('budgetRub')?.value??'500'),
    consecutiveFailures:Number(store.getSetting('consecutiveFailures')?.value??'3'),
    errorRatePercent:Number(store.getSetting('errorRatePercent')?.value??'10'),
    errorWindowMinutes:Number(store.getSetting('errorWindowMinutes')?.value??'5'),
    minimumCalls:Number(store.getSetting('minimumCalls')?.value??'20'),
  }
}
function moscowParts(date=new Date()) {
  const parts=new Intl.DateTimeFormat('en-GB',{timeZone:'Europe/Moscow',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).formatToParts(date)
  return Object.fromEntries(parts.map(p=>[p.type,p.value]))
}
function localMidnight(dateString:string) { return new Date(`${dateString}T00:00:00+03:00`) }
export function isDailyReportDue(now:Date, reportTime:string) {
  const local=moscowParts(now)
  return `${local.hour}:${local.minute}`>=reportTime
}

export function isErrorRateAlert(calls:number,errors:number,minimumCalls:number,thresholdPercent:number) {
  return calls>=minimumCalls&&calls>0&&errors>=0&&errors<=calls&&errors/calls*100>=thresholdPercent
}

export function startScheduler(store:Store) {
  let busy=false
  const tick=async()=>{
    if(busy)return
    busy=true
    try {
      const now=new Date()
      const local=moscowParts(now)
      const minute=local.minute??'00'
      const date=`${local.year}-${local.month}-${local.day}`
      const dayStart=localMidnight(date)
      const currentSettings=settings(store)
      let serviceHealthy=false
      try {serviceHealthy=(await fetch(serviceURL,{signal:AbortSignal.timeout(3000)})).ok}catch{}
      const serviceDown=store.getSetting('serviceDownActive')?.value==='true'
      if(!serviceHealthy&&!serviceDown&&await notifyOwner('API сервиса недоступен. Observer продолжает работать и проверит восстановление.')) store.setSetting('serviceDownActive','true')
      else if(serviceHealthy&&serviceDown&&await notifyOwner('API сервиса снова отвечает.')) store.setSetting('serviceDownActive','false')
      const todayRows=store.summary(dayStart.toISOString(),now.toISOString()) as Array<{costRub:number|null}>
      const daily=Number(todayRows.reduce((n,r)=>n+Number(r.costRub||0),0))
      if(daily>=currentSettings.budgetRub&&!store.wasDelivered(`budget:${date}`)) {
        if(await notifyOwner(`Бюджет превышен: ${daily.toFixed(2)} ₽ из ${currentSettings.budgetRub} ₽ с начала суток по Москве. В сумму входят вызовы сервиса и наблюдателя; неизвестные стоимости могут сделать итог неполным.`)) store.markDelivered(`budget:${date}`)
      }
      const recent=store.recent(new Date(now.getTime()-currentSettings.errorWindowMinutes*60000).toISOString()) as Array<{status:string;startedAt:string}>
      const completed=recent.filter(row=>row.status==='success'||row.status==='error')
      const windowStats=store.recentStats(new Date(now.getTime()-currentSettings.errorWindowMinutes*60000).toISOString())
      const windowCalls=Number(windowStats.calls??0)
      const windowErrors=Number(windowStats.errors??0)
      if(isErrorRateAlert(windowCalls,windowErrors,currentSettings.minimumCalls,currentSettings.errorRatePercent)&&!store.wasDelivered(`error-rate:${date}:${local.hour}:${minute.slice(0,1)}`)) {
        const key=`error-rate:${date}:${local.hour}:${minute.slice(0,1)}`
        if(await notifyOwner(`Всплеск ошибок: ${windowErrors}/${windowCalls} (${(100*windowErrors/windowCalls).toFixed(1)}%) за последние ${currentSettings.errorWindowMinutes} минут. Порог — ${currentSettings.errorRatePercent}%.`)) store.markDelivered(key)
      }
      const consecutive=completed.slice(0,currentSettings.consecutiveFailures).every(row=>row.status==='error')
      if(completed.length>=currentSettings.consecutiveFailures&&consecutive&&!store.wasDelivered(`consecutive:${date}`)) {
        if(await notifyOwner(`${currentSettings.consecutiveFailures} неудачных обращения к модели подряд. Проверьте /status и отчёт.`)) store.markDelivered(`consecutive:${date}`)
      }
      const reportTime=store.getSetting('reportTime')?.value??'10:00'
      if(isDailyReportDue(now,reportTime)) {
        const reportKey=`daily:${date}`
        if(!store.wasDelivered(reportKey)) {
          const from=new Date(dayStart.getTime()-86400000).toISOString()
          const to=dayStart.toISOString()
          const rows=store.summary(from,to) as Array<{source:string;calls:number;errors:number;assistantDiagnostics:number;inputTokens:number;outputTokens:number;costRub:number;unknownCosts:number}>
          const totals=rows.reduce((a,r)=>({calls:a.calls+r.calls,errors:a.errors+r.errors,diagnostics:a.diagnostics+Number(r.assistantDiagnostics||0),input:a.input+Number(r.inputTokens||0),output:a.output+Number(r.outputTokens||0),cost:a.cost+Number(r.costRub||0),unknown:a.unknown+Number(r.unknownCosts||0)}),{calls:0,errors:0,diagnostics:0,input:0,output:0,cost:0,unknown:0})
          const observer=rows.find(r=>r.source==='observer')
          const top=store.top(from,to,'cost',3) as Array<{model:string;costRub:number|null}>
          const slow=store.top(from,to,'duration',3) as Array<{model:string;durationMs:number}>
          const toolCalls=store.toolSummary(from,to) as Array<{toolName:string;calls:number;errors:number}>
          const dailyReport=`Ежедневная сводка · ${new Date(dayStart.getTime()-86400000).toLocaleDateString('ru-RU',{timeZone:'Europe/Moscow'})} МСК\nРасход ${totals.cost.toFixed(2)} ₽ (наблюдатель ${Number(observer?.costRub||0).toFixed(2)} ₽)\nВызовы ${totals.calls}; ошибки провайдера ${totals.errors} (${totals.calls?(100*totals.errors/totals.calls).toFixed(1):'0.0'}%)\nОшибки обработки помощника: ${totals.diagnostics}\nТокены: вход ${totals.input}; выход ${totals.output}\nНеизвестная стоимость: ${totals.unknown}\nИнструменты: ${toolCalls.map(row=>`${row.toolName}: ${row.calls} (ошибок ${row.errors})`).join('; ')||'вызовов нет'}\nДорогие вызовы: ${top.map((r)=>`${r.model} ${Number(r.costRub).toFixed(2)} ₽`).join('; ')||'нет данных'}\nМедленные вызовы: ${slow.map((r)=>`${r.model} ${(r.durationMs/1000).toFixed(1)} с`).join('; ')||'нет данных'}`
          if(await notifyOwner(dailyReport,{from,to})) store.markDelivered(reportKey)
        }
      }
    } catch { /* next tick retries; API gaps are reported in /status */ }
    finally {busy=false}
  }
  const timer=setInterval(()=>void tick(),30000)
  void tick()
  return ()=>clearInterval(timer)
}
