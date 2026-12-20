<script setup lang="ts">
import type { AssistantActionView } from '@gde/contracts'
const props = defineProps<{ action: AssistantActionView; busy?: boolean }>()
const emit = defineEmits<{ decide: [actionId: string, decision: 'confirm' | 'reject']; prepared: [] }>()
const photoConversationId = computed(() => props.action.type === 'create_photo_item' || props.action.type === 'update_photo_item' ? props.action.conversationId : undefined)
const statusText: Record<AssistantActionView['status'], string> = { pending: 'Ждёт подтверждения', committed: 'Выполнено', rejected: 'Отклонено', expired: 'Срок подтверждения истёк', conflict: 'Данные изменились', failed: 'Не удалось сохранить' }
const preview = computed(() => props.action.preview)
const rows = computed(() => {
  const value = preview.value
  if (value.operation === 'create_place') return [{ label: 'Создать место', before: '—', after: String(value.name ?? '') + ' · ' + String(value.location ?? '') }]
  if (value.operation === 'update_place') {
    const before = value.place as Record<string, unknown> | undefined
    const after = value.after as Record<string, unknown> | undefined
    return ['name', 'location', 'hint'].filter((key) => JSON.stringify(before?.[key] ?? null) !== JSON.stringify(after?.[key] ?? null)).map((key) => ({ label: key === 'name' ? 'Название' : key === 'location' ? 'Где стоит' : 'Подсказка', before: String(before?.[key] ?? '—'), after: String(after?.[key] ?? '—') }))
  }
  if (value.operation === 'add_items') {
    const place = value.place as Record<string, unknown> | undefined
    return [
      { label: 'Добавить вещи', before: '—', after: Array.isArray(value.items) ? value.items.map((item) => String((item as Record<string, unknown>).name ?? '')).join(', ') : '' },
      { label: 'Место хранения', before: '—', after: String(place?.name ?? '') + ' · ' + String(place?.location ?? '') },
    ]
  }
  if (value.operation === 'update_item') {
    const item = value.item as Record<string, unknown> | undefined
    const changes = value.changes as Record<string, unknown> | undefined
    return Object.entries(changes ?? {}).map(([key, next]) => ({ label: key === 'name' ? 'Название вещи' : 'Описание', before: String(item?.[key] ?? '—'), after: String(next ?? '—') }))
  }
  if (value.operation === 'move_item') {
    const item = value.item as Record<string, unknown> | undefined
    const from = value.from as Record<string, unknown> | undefined
    const to = value.to as Record<string, unknown> | undefined
    return [
      { label: 'Вещь', before: '—', after: String(item?.name ?? '') },
      { label: 'Место хранения', before: String(from?.name ?? '') + ' · ' + String(from?.location ?? ''), after: String(to?.name ?? '') + ' · ' + String(to?.location ?? '') },
    ]
  }
  return []
})
const receiptText = computed(() => {
  const receipt = props.action.receipt
  if (!receipt) return ''
  const affected = Array.isArray(receipt.affectedEntities) ? receipt.affectedEntities as Array<Record<string, unknown>> : []
  if (props.action.type === 'create_place') return 'Создано место хранения' + (affected[0]?.id ? ' №' + affected[0].id : '')
  if (props.action.type === 'create_photo_item') return 'Вещь сохранена'
  if (props.action.type === 'add_items') return 'Добавлено вещей: ' + affected.filter((entity) => entity.entity === 'item').length
  if (props.action.type === 'move_item') return 'Вещь перенесена в новое место хранения'
  if (props.action.type === 'update_place') return 'Сведения о месте хранения обновлены'
  return 'Сведения о вещи обновлены'
})
</script>

<template>
  <PhotoItemPreview v-if="action.type === 'create_photo_item' || action.type === 'update_photo_item'" :action="action" :conversation-id="photoConversationId" :busy="busy" @decide="(actionId, decision) => emit('decide', actionId, decision)" @prepared="emit('prepared')" />
  <section v-else class="assistant-action" :class="'assistant-action--' + action.status" :aria-label="'Изменение: ' + statusText[action.status]">
    <div class="assistant-action__heading"><strong>{{ statusText[action.status] }}</strong><span>Изменение инвентаря</span></div>
    <dl v-if="rows.length" class="assistant-action__changes">
      <template v-for="(row, index) in rows" :key="index">
        <dt>{{ row.label }}</dt><dd><span>{{ row.before }}</span><span aria-hidden="true">→</span><strong>{{ row.after }}</strong></dd>
      </template>
    </dl>
    <p v-if="action.status === 'pending'" class="muted">Данные изменятся только после подтверждения.</p>
    <p v-if="action.status === 'committed' && receiptText" class="assistant-action__receipt">{{ receiptText }}</p>
    <p v-if="action.error?.message" class="error-text" role="alert">{{ action.error.message }}</p>
    <div v-if="action.status === 'pending'" class="assistant-action__buttons">
      <button type="button" class="assistant-button assistant-button--primary" :disabled="busy" @click="emit('decide', action.id, 'confirm')">{{ busy ? 'Сохраняю…' : 'Подтвердить' }}</button>
      <button type="button" class="assistant-button" :disabled="busy" @click="emit('decide', action.id, 'reject')">Отклонить</button>
    </div>
    <time class="muted" :datetime="action.createdAt">Создано {{ new Date(action.createdAt).toLocaleString() }}</time>
  </section>
</template>
