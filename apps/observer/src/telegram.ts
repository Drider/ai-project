import type { openTelemetryStore } from './store.ts'

type Store = ReturnType<typeof openTelemetryStore>
type Update = { update_id:number; message?:{ chat:{id:number;type:string}; from?:{id:number}; text?:string }; callback_query?:{id:string;from:{id:number};message?:{chat:{id:number}};data?:string} }
const token = process.env.TELEGRAM_BOT_TOKEN
const ownerId = Number(process.env.TELEGRAM_OWNER_ID)
const allowedChatId = Number(process.env.TELEGRAM_CHAT_ID)
const apiToken = process.env.MONITORING_API_TOKEN!
const apiURL = process.env.MONITORING_API_URL ?? 'http://127.0.0.1:3100'
const llmURL = process.env.LLM_BASE_URL
const llmKey = process.env.LLM_API_KEY
const observerModel = process.env.OBSERVER_MODEL ?? process.env.LLM_ASSISTANT_MODEL ?? process.env.LLM_TEXT_MODEL
let pendingSetting: string | null = null

async function telegram(method:string, body:Record<string,unknown>) {
  if (!token) return null
  const response = await fetch(`https://api.telegram.org/bot${token}/${method}`, { method:'POST', headers:{'content-type':'application/json'}, body:JSON.stringify(body), signal:AbortSignal.timeout(20000) })
  const result = await response.json() as {ok:boolean;result:any}
  if (!result.ok) throw new Error(`telegram_${method}_failed`)
  return result.result
}
async function send(chatId:number,text:string,replyMarkup?:unknown) {
  for (let offset=0;offset<text.length;offset+=3900) await telegram('sendMessage',{chat_id:chatId,text:text.slice(offset,offset+3900),...(replyMarkup?{reply_markup:replyMarkup}:{})})
}
async function monitoring(path:string,method='GET',body?:unknown) {
  const response=await fetch(`${apiURL}${path}`,{method,headers:{authorization:`Bearer ${apiToken}`,'content-type':'application/json'},...(body===undefined?{}:{body:JSON.stringify(body)}),signal:AbortSignal.timeout(5000)})
  if(!response.ok) throw new Error(`monitoring_api_${response.status}`)
  return response.json() as Promise<any>
}
export async function notifyOwner(text:string): Promise<boolean> {
  if(!token||!Number.isSafeInteger(allowedChatId)||allowedChatId<=0) return false
  await send(allowedChatId,text)
  return true
}
function dates() {
  const now=new Date()
  const parts=new Intl.DateTimeFormat('en-CA',{timeZone:'Europe/Moscow',year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(now)
  const values=Object.fromEntries(parts.map(p=>[p.type,p.value]))
  const localDate=`${values.year}-${values.month}-${values.day}`
  const start=new Date(`${localDate}T00:00:00+03:00`)
  return {localDate,start,end:new Date(start.getTime()+86400000)}
}
async function report(store:Store,from:Date,to:Date) {
  let rows:Array<{source:string;calls:number;errors:number;assistantDiagnostics:number;inputTokens:number;outputTokens:number;costRub:number;unknownCosts:number;averageDurationMs:number}>
  let expensive:Array<{model:string;costRub:number|null}>
  let slow:Array<{model:string;durationMs:number}>
  try {
    const query=new URLSearchParams({from:from.toISOString(),to:to.toISOString()})
    const summary=await monitoring(`/internal/summary?${query}`)
    const top=await monitoring(`/internal/requests?${query}&sort=cost&limit=3`)
    const latency=await monitoring(`/internal/requests?${query}&sort=duration&limit=3`)
    rows=summary.rows;expensive=top.rows;slow=latency.rows
  } catch(error) {
    console.error(`Observer Monitoring API report fallback (${error instanceof Error?error.message:'unknown'})`)
    rows=store.summary(from.toISOString(),to.toISOString()) as typeof rows
    expensive=store.top(from.toISOString(),to.toISOString(),'cost',3) as typeof expensive
    slow=store.top(from.toISOString(),to.toISOString(),'duration',3) as typeof slow
  }
  const all=rows.reduce((a,r)=>({calls:a.calls+r.calls,errors:a.errors+r.errors,diagnostics:a.diagnostics+Number(r.assistantDiagnostics||0),input:a.input+(r.inputTokens||0),output:a.output+(r.outputTokens||0),cost:a.cost+(r.costRub||0),unknown:a.unknown+r.unknownCosts}),{calls:0,errors:0,diagnostics:0,input:0,output:0,cost:0,unknown:0})
  const observer=rows.find(r=>r.source==='observer')
  return `Сводка · ${from.toLocaleDateString('ru-RU',{timeZone:'Europe/Moscow'})} МСК\nРасход: ${all.cost.toFixed(2)} ₽${observer?` (наблюдатель ${Number(observer.costRub||0).toFixed(2)} ₽)`:''}\nВызовы: ${all.calls}; ошибки провайдера: ${all.errors} (${all.calls?(100*all.errors/all.calls).toFixed(1):'0.0'}%)\nОшибки обработки помощника: ${all.diagnostics}\nТокены: вход ${all.input}; выход ${all.output}\nНеизвестная стоимость: ${all.unknown}\nДорогие вызовы: ${expensive.map((r)=>`${r.model} · ${Number(r.costRub).toFixed(2)} ₽`).join('; ')||'нет данных'}\nМедленные вызовы: ${slow.map((r)=>`${r.model} · ${(r.durationMs/1000).toFixed(1)} с`).join('; ')||'нет данных'}\nОбновлено: ${new Date().toLocaleTimeString('ru-RU',{timeZone:'Europe/Moscow'})} МСК`
}
async function errorsReport(store:Store) {
  const to=new Date(),from=new Date(to.getTime()-86400000)
  let rows:Array<{traceId:string;startedAt:string;operation:string;model:string;phase:string|null;errorCode:string;diagnosticCode:string|null;toolName:string|null}>
  try {
    const query=new URLSearchParams({from:from.toISOString(),to:to.toISOString(),limit:'20'})
    rows=(await monitoring(`/internal/errors?${query}`)).rows
  } catch(error) {
    console.error(`Observer Monitoring API errors fallback (${error instanceof Error?error.message:'unknown'})`)
    rows=store.errors(from.toISOString(),to.toISOString(),20) as typeof rows
  }
  if(!rows.length)return 'Ошибок с диагностическими кодами за последние 24 часа нет.'
  return `Ошибки за последние 24 часа:\n${rows.map(row=>`${new Date(row.startedAt).toLocaleString('ru-RU',{timeZone:'Europe/Moscow'})} МСК · ${row.errorCode}${row.diagnosticCode?` / ${row.diagnosticCode}`:''}\n${row.operation} · ${row.model}${row.phase?` · ${row.phase}`:''}${row.toolName?` · ${row.toolName}`:''}\ntraceId: ${row.traceId}`).join('\n\n')}`
}
async function settings(store:Store) {
  const localSettings={
    budgetRub:Number(store.getSetting('budgetRub')?.value??'500'),
    consecutiveFailures:Number(store.getSetting('consecutiveFailures')?.value??'3'),
    errorRatePercent:Number(store.getSetting('errorRatePercent')?.value??'10'),
    errorWindowMinutes:Number(store.getSetting('errorWindowMinutes')?.value??'5'),
    minimumCalls:Number(store.getSetting('minimumCalls')?.value??'20'),
    captureContent:store.getSetting('captureContent')?.value==='true',
    captureRaw:store.getSetting('captureRaw')?.value==='true',
  }
  let s=localSettings
  let source='API'
  try {s={...localSettings,...await monitoring('/internal/settings')}}
  catch(error) {source='локальная SQLite';console.error(`Observer Monitoring API settings fallback (${error instanceof Error?error.message:'unknown'})`)}
  const keyboard={inline_keyboard:[
    [{text:`Бюджет: ${s.budgetRub} ₽`,callback_data:'set:budgetRub'}],
    [{text:`Ошибки подряд: ${s.consecutiveFailures}`,callback_data:'set:consecutiveFailures'},{text:`Доля: ${s.errorRatePercent}%`,callback_data:'set:errorRatePercent'}],
    [{text:`Окно: ${s.errorWindowMinutes} мин`,callback_data:'set:errorWindowMinutes'},{text:`Минимум: ${s.minimumCalls}`,callback_data:'set:minimumCalls'}],
    [{text:`Тексты: ${s.captureContent?'вкл':'выкл'}`,callback_data:'set:captureContent'},{text:`Raw логи: ${s.captureRaw?'вкл':'выкл'}`,callback_data:'set:captureRaw'}],
  ]}
  return {text:'Настройки наблюдателя. Захват текстов и raw-трассировок по умолчанию выключен.',keyboard,source}
}
async function saveSetting(store:Store,key:string,value:number|boolean) {
  if(key!=='captureContent'&&key!=='captureRaw') {
    const bounds:Record<string,[number,number]>={budgetRub:[1,100000],consecutiveFailures:[1,20],errorRatePercent:[1,100],errorWindowMinutes:[1,60],minimumCalls:[1,10000]}
    const limits=bounds[key]
    const numeric=Number(value)
    if(!limits||!Number.isFinite(numeric)||numeric<limits[0]||numeric>limits[1]) throw new Error('setting_out_of_range')
  }
  try {await monitoring('/internal/settings','PUT',{key,value})}
  catch(error) {
    console.error(`Observer Monitoring API settings write fallback (${error instanceof Error?error.message:'unknown'})`)
    store.setSetting(key,String(value))
    store.setSetting('version',String(Number(store.getSetting('version')?.value??'1')+1))
  }
}
async function traceReport(store:Store,traceId:string) {
  let events:Array<Record<string,unknown>>
  try {events=(await monitoring(`/internal/traces/${encodeURIComponent(traceId)}`)).events}
  catch(error) {console.error(`Observer Monitoring API trace fallback (${error instanceof Error?error.message:'unknown'})`);events=store.trace(traceId) as typeof events}
  if(!events.length)return `Для trace ${traceId} событий нет.`
  return `Raw trace ${traceId}\n${JSON.stringify(events,null,2)}`
}
async function answerQuestion(question:string,context:string,store:Store) {
  if(!llmURL||!llmKey||!observerModel) return `По данным мониторинга за выбранный период:\n${context}`
  const started=Date.now()
  const eventId=crypto.randomUUID()
  try {
    const response=await fetch(`${llmURL.replace(/\/$/u,'')}/chat/completions`,{method:'POST',headers:{authorization:`Bearer ${llmKey}`,'content-type':'application/json'},body:JSON.stringify({model:observerModel,temperature:0.1,messages:[{role:'system',content:'Ты агент-наблюдатель сервиса. Отвечай кратко по-русски и только на основе переданных метрик. Если данных не хватает, так и скажи. Чётко отделяй факт от гипотезы.'},{role:'user',content:`Вопрос владельца: ${question}\n\nДанные Monitoring API за период (факты):\n${context}`}]}),signal:AbortSignal.timeout(30000)})
    if(!response.ok) throw new Error(`llm_${response.status}`)
    const payload=await response.json() as {choices?:Array<{message?:{content?:string}}>;usage?:{prompt_tokens?:number;completion_tokens?:number;cost_rub?:number};model?:string}
    const usage=payload.usage
    const event={eventId,traceId:eventId,startedAt:new Date(started).toISOString(),finishedAt:new Date().toISOString(),source:'observer' as const,operation:'observer',model:payload.model??observerModel,status:'success',durationMs:Date.now()-started,inputTokens:usage?.prompt_tokens??null,outputTokens:usage?.completion_tokens??null,costRub:usage?.cost_rub??null,costQuality:usage?.cost_rub===undefined?'unknown' as const:'reported' as const,toolName:null}
    try {await monitoring('/internal/events','POST',[event])} catch {store.insert([event])}
    return payload.choices?.[0]?.message?.content?.trim()||`По данным мониторинга:\n${context}`
  } catch {
    return `Не удалось получить пояснение модели. Данные API:\n${context}`
  }
}
async function handle(update:Update,store:Store) {
  const message=update.message
  if(message) {
    if(message.chat.type!=='private'||message.from?.id!==ownerId||message.chat.id!==allowedChatId) return
    const text=message.text?.trim()??''
    if(pendingSetting) {
      const key=pendingSetting
      pendingSetting=null
      if(key==='captureContent'||key==='captureRaw') {
        if(text.toLowerCase()!=='да') return send(message.chat.id,'Сохранение текстов не включено.')
        await saveSetting(store,key,true)
      } else {
        const value=Number(text.replace(',','.'))
        if(!Number.isFinite(value)) return send(message.chat.id,'Нужно отправить число. Откройте /settings и выберите параметр ещё раз.')
        try {await saveSetting(store,key,value)} catch {return send(message.chat.id,'Значение вне допустимого диапазона. Откройте /settings и задайте параметр ещё раз.')}
      }
      const refreshed=await settings(store)
      return send(message.chat.id,`Настройка сохранена.\n${refreshed.text}`,refreshed.keyboard)
    }
    if(text==='/start'||text==='/help') return send(message.chat.id,'Наблюдатель сервиса готов. Команды: /status, /report, /errors, /trace <traceId>, /settings. Можно спросить о расходах и запросах.')
    if(text==='/settings') {const s=await settings(store);return send(message.chat.id,s.text,s.keyboard)}
    if(text==='/status') {
      let apiHealthy=false
      try {apiHealthy=(await fetch(`${apiURL}/health`,{signal:AbortSignal.timeout(3000)})).ok}catch{}
      const state=await settings(store)
      const current={budgetRub:Number(store.getSetting('budgetRub')?.value??'500'),consecutiveFailures:Number(store.getSetting('consecutiveFailures')?.value??'3'),errorRatePercent:Number(store.getSetting('errorRatePercent')?.value??'10'),errorWindowMinutes:Number(store.getSetting('errorWindowMinutes')?.value??'5'),minimumCalls:Number(store.getSetting('minimumCalls')?.value??'20')}
      return send(message.chat.id,`Monitoring API: ${apiHealthy?'процесс отвечает':'недоступен'}\nЗапросы к данным: ${state.source}\nБюджет: ${current.budgetRub} ₽/сутки\nПорог: ${current.consecutiveFailures} ошибок подряд или ${current.errorRatePercent}% за ${current.errorWindowMinutes} мин при ${current.minimumCalls}+ вызовах.`)
    }
    if(text==='/report') {const {start}=dates();return send(message.chat.id,await report(store,new Date(start.getTime()-86400000),start))}
    if(text==='/errors') return send(message.chat.id,await errorsReport(store))
    if(text.startsWith('/trace ')) {
      const traceId=text.slice('/trace '.length).trim()
      if(!/^[a-zA-Z0-9._:-]{1,100}$/u.test(traceId)) return send(message.chat.id,'Формат: /trace <traceId>')
      return send(message.chat.id,await traceReport(store,traceId))
    }
    if(text) {
      const {start,end}=dates()
      const period=/недел|week/iu.test(text)?7:1
      const context=await report(store,new Date(start.getTime()-period*86400000),new Date())
      return send(message.chat.id,await answerQuestion(text,context,store))
    }
  }
  const callback=update.callback_query
  if(callback&&callback.from.id===ownerId&&callback.message?.chat.id===allowedChatId&&callback.data?.startsWith('set:')) {
    const key=callback.data.slice(4)
    if(key==='captureContent'||key==='captureRaw') {
      const currentSettings={captureRaw:store.getSetting('captureRaw')?.value==='true',captureContent:store.getSetting('captureContent')?.value==='true'}
      const isEnabled=key==='captureRaw'?currentSettings.captureRaw:currentSettings.captureContent
      if(!isEnabled) {
        pendingSetting=key
        const prompt=key==='captureRaw'
          ? 'В raw сохраняются исходные тела запросов и ответов модели, включая контекст и вызовы инструментов. Данные могут содержать сведения инвентаря; секреты редактируются, срок хранения — 7 дней. Отправьте «да» для включения.'
          : 'Текст запросов и ответов будет сохраняться 7 дней. Отправьте «да» для подтверждения.'
        await telegram('answerCallbackQuery',{callback_query_id:callback.id,text:'Отправьте «да», чтобы включить сбор.'})
        return send(allowedChatId,prompt)
      }
      await saveSetting(store,key,false)
    } else {
      const labels:Record<string,string>={budgetRub:'бюджет',consecutiveFailures:'ошибки подряд',errorRatePercent:'доля ошибок',errorWindowMinutes:'окно ошибок',minimumCalls:'минимум вызовов'}
      pendingSetting=key
      await telegram('answerCallbackQuery',{callback_query_id:callback.id,text:`Введите новое значение: ${labels[key]??key}`})
      return send(allowedChatId,`Введите новое значение для параметра «${labels[key]??key}».`)
    }
    await telegram('answerCallbackQuery',{callback_query_id:callback.id,text:'Настройка сохранена.'})
    const s=await settings(store);return send(allowedChatId,s.text,s.keyboard)
  }
}

export function startTelegram(store:Store) {
  if(!token) {console.log('Telegram observer is disabled until TELEGRAM_BOT_TOKEN is configured');return ()=>{}}
  if(!Number.isSafeInteger(ownerId)||!Number.isSafeInteger(allowedChatId)) throw new Error('TELEGRAM_OWNER_ID and TELEGRAM_CHAT_ID are required with bot token')
  let stopped=false
  let offset=Number(store.getSetting('telegramUpdateOffset')?.value??'0')
  const loop=(async()=>{while(!stopped){try{
    const response=await fetch(`https://api.telegram.org/bot${token}/getUpdates?timeout=25&offset=${offset}`,{signal:AbortSignal.timeout(35000)})
    const payload=await response.json() as {ok:boolean;result:Update[]}
    if(payload.ok) for(const update of payload.result){offset=update.update_id+1;store.setSetting('telegramUpdateOffset',String(offset));try{await handle(update,store)}catch(error){const code=error instanceof Error?error.name:'unknown';console.error(`Observer Telegram update ${update.update_id} failed (${code})`);const chat=update.message?.chat.id??update.callback_query?.message?.chat.id;if(chat===allowedChatId)await send(chat,'Не удалось выполнить команду. Попробуйте ещё раз.').catch(()=>{})}}
  }catch{await new Promise(r=>setTimeout(r,3000))}}})()
  return ()=>{stopped=true;void loop}
}
