import type { ChangeKind, ControlChange, openControlRepository } from './repository.ts'
import { validateObserverSetting } from '../setting-validation.ts'
import { prepareMonitoringConfig, type ManagedMonitoringConfig, type MonitoringConfigPatch } from './configs.ts'
import { MANAGED_RELEASE } from './policy.ts'

type Repository = ReturnType<typeof openControlRepository>

export function prepareChange(input: {
  repository: Repository
  kind: ChangeKind
  baseRevision: string
  payload: unknown
  diff: string
  checks: string[]
  consequences: string
  ownerId: string
  chatId: string
  taskId?: string
  now?: Date
}) {
  return input.repository.create(input)
}

export function prepareSettingChange(input: {
  repository: Repository
  key: string
  value: number | boolean | string
  baseRevision: string
  ownerId: string
  chatId: string
  taskId?: string
  now?: Date
}) {
  validateObserverSetting(input.key,input.value)
  const displayValue = typeof input.value === 'boolean' ? (input.value ? 'включить' : 'выключить') : String(input.value)
  return prepareChange({
    ...input,
    kind: 'setting',
    payload: { key: input.key, value: input.value },
    diff: `${input.key}: текущее значение → ${displayValue}`,
    checks: ['Параметр входит в allowlist.','Значение прошло серверную проверку диапазона.','Повторное подтверждение и устаревшая ревизия отклоняются.'],
    consequences: input.key === 'captureRaw' && input.value === true
      ? 'В raw попадут тела запросов и ответов на срок хранения raw-данных (7 дней).'
      : 'Изменится только выбранная настройка наблюдателя; конфиги и данные сервиса не затрагиваются.',
    now: input.now,
  })
}

export function prepareMonitoringConfigChange(input: {
  repository: Repository
  current: ManagedMonitoringConfig
  patch: MonitoringConfigPatch
  baseRevision: string
  ownerId: string
  chatId: string
  taskId?: string
  now?: Date
}) {
  const prepared=prepareMonitoringConfig({current:input.current,patch:input.patch})
  return prepareChange({
    repository:input.repository,
    kind:'monitoring_config',
    baseRevision:input.baseRevision,
    payload:{config:prepared.config,files:prepared.files},
    diff:prepared.diff,
    checks:prepared.checks,
    consequences:prepared.consequences,
    ownerId:input.ownerId,
    chatId:input.chatId,
    taskId:input.taskId,
    now:input.now,
  })
}

export function prepareMonitoringDeployment(input: {
  repository: Repository
  baseRevision: string
  ownerId: string
  chatId: string
  taskId?: string
  now?: Date
}) {
  const payload={
    schemaVersion:MANAGED_RELEASE.schemaVersion,
    services:['prometheus','grafana','node-exporter'],
    images:{
      prometheus:MANAGED_RELEASE.images.prometheus,
      grafana:MANAGED_RELEASE.images.grafana,
      'node-exporter':MANAGED_RELEASE.images.nodeExporter,
    },
  }
  return prepareChange({
    ...input,
    kind:'deploy',
    payload,
    diff:`Сверить и развернуть управляемые сервисы мониторинга: Prometheus ${payload.images.prometheus}, Grafana ${payload.images.grafana}, node-exporter ${payload.images['node-exporter']}.`,
    checks:['Образы и список сервисов закреплены серверной политикой.','Проверяются текущий Compose, управляемые конфиги, targets и Grafana datasource.','Успешное состояние подтверждается health-check после запуска.'],
    consequences:'Затрагиваются только контейнеры Prometheus, Grafana и node-exporter. При здоровом стеке перезапуска не будет; тома с метриками и настройками Grafana сохраняются. Частично существующий стек не изменяется и требует отдельной диагностики.',
  })
}

export async function confirmChange(input: {
  repository: Repository
  id: string
  ownerId: string
  chatId: string
  currentRevision: string
  applySetting?: (key: string, value: number | boolean | string, changeId: string, baseRevision: string) => Promise<void>
  now?: Date
}): Promise<ControlChange> {
  const queued = input.repository.confirm({ id: input.id, ownerId: input.ownerId, chatId: input.chatId, baseRevision: input.currentRevision, now: input.now })
  if (queued.kind !== 'setting') return queued
  if (!input.applySetting) {
    input.repository.transition({ id: queued.id, from: 'queued', to: 'failed', result: { code: 'setting_executor_unavailable' }, now: input.now })
    throw new Error('setting_executor_unavailable')
  }
  input.repository.transition({ id: queued.id, from: 'queued', to: 'running', now: input.now })
  const payload = queued.payload as { key: string; value: number | boolean | string }
  try {
    await input.applySetting(payload.key,payload.value,queued.id,queued.baseRevision)
    return input.repository.transition({ id: queued.id, from: 'running', to: 'succeeded', result: { applied: true }, now: input.now })
  } catch (error) {
    input.repository.transition({ id: queued.id, from: 'running', to: 'failed', result: { code: error instanceof Error ? error.message : 'change_apply_failed' }, now: input.now })
    throw error
  }
}

export function rejectChange(input: { repository: Repository; id: string; ownerId: string; chatId: string; now?: Date }) {
  const change = input.repository.get(input.id)
  if (!change || change.state !== 'awaiting_confirmation') throw new Error('change_not_pending')
  if (change.ownerId !== input.ownerId || change.chatId !== input.chatId) throw new Error('change_forbidden')
  if (Date.parse(change.expiresAt) <= (input.now??new Date()).getTime()) return input.repository.transition({ id: change.id, from: 'awaiting_confirmation', to: 'expired', now: input.now })
  return input.repository.transition({ id: change.id, from: 'awaiting_confirmation', to: 'rejected', now: input.now })
}

export function cancelChange(input: { repository: Repository; id: string; ownerId: string; chatId: string; now?: Date }) {
  const change=input.repository.get(input.id)
  if(!change)throw new Error('change_not_found')
  if(change.ownerId!==input.ownerId||change.chatId!==input.chatId)throw new Error('change_forbidden')
  if(change.state==='awaiting_confirmation') {
    if(Date.parse(change.expiresAt)<=(input.now??new Date()).getTime())return input.repository.transition({id:change.id,from:'awaiting_confirmation',to:'expired',now:input.now})
    return input.repository.transition({id:change.id,from:'awaiting_confirmation',to:'cancelled',now:input.now})
  }
  if(change.state==='queued')return input.repository.transition({id:change.id,from:'queued',to:'cancelled',now:input.now})
  throw new Error('change_cannot_be_cancelled')
}

export function assertConfirmedSettingChange(input: {
  change: ControlChange | null
  ownerId: string
  chatId: string
  currentRevision: string
  key: string
  value: number | boolean | string
}) {
  const payload=input.change?.payload as {key?:unknown;value?:unknown}|null
  if(!input.change||input.change.kind!=='setting'||input.change.state!=='running'||input.change.ownerId!==input.ownerId||input.change.chatId!==input.chatId||payload?.key!==input.key||payload?.value!==input.value) throw new Error('change_confirmation_required')
  if(input.change.baseRevision!==input.currentRevision)throw new Error('change_revision_conflict')
}
