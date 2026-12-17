<script setup lang="ts">
import type { AssistantSessionState } from '@gde/api-client'
import type { AssistantEvent } from '@gde/contracts'
import type { ActionView } from '@gde/contracts'
const props = defineProps<{ state: AssistantSessionState }>()
const emit = defineEmits<{ send: [text: string]; decide: [actionId: string, decision: 'confirm' | 'reject']; loadEarlier: []; retry: []; retryInterrupted: [] }>()
const draft = ref('')
const busy = computed(() => props.state.activeTurn?.status === 'queued' || props.state.activeTurn?.status === 'running')
const interrupted = computed(() => {
  const notice = [...props.state.events].reverse().find((event) => event.part.type === 'notice' && event.part.code === 'turn_interrupted')
  const lastUser = [...props.state.events].reverse().find((event) => event.part.type === 'user_message')
  return !!notice?.turnId && lastUser?.turnId === notice.turnId
})
const actionEvents = computed(() => {
  const latest = new Map<string, { event: AssistantEvent; action: ActionView }>()
  for (const event of props.state.events) if (event.part.type === 'action' && event.part.state) latest.set(event.part.actionId, { event, action: event.part.state })
  return latest
})
const renderedActionIds = computed(() => new Set([...actionEvents.value.keys(), ...(props.state.pendingAction ? [props.state.pendingAction.id] : [])]))
function send(): void {
  if (draft.value.trim() && !busy.value && !props.state.pendingAction) emit('send', draft.value)
}
function forwardDecision(actionId: string, decision: 'confirm' | 'reject'): void { emit('decide', actionId, decision) }
watch(() => props.state.sending, (sending, wasSending) => { if (wasSending && !sending && !props.state.error) draft.value = '' })
</script>

<template>
  <main class="assistant-page">
    <header class="assistant-page__header">
      <div><p class="eyebrow">AI-помощник</p><h1>{{ state.conversation?.title ?? 'Диалог' }}</h1><p class="muted">Помощник ищет по вашему инвентарю. Изменения требуют подтверждения.</p></div>
      <NuxtLink class="assistant-back" to="/assistant">Все диалоги</NuxtLink>
    </header>
    <div v-if="state.error" class="assistant-error" role="alert"><p>{{ state.error }}</p><button class="assistant-button" type="button" @click="emit('retry')">Повторить</button></div>
    <p v-if="busy" class="assistant-working" role="status">Помощник обрабатывает запрос…</p>
    <p v-if="interrupted" class="assistant-error" role="alert">Предыдущий ход прервался при перезапуске.<button class="assistant-button" type="button" @click="emit('retryInterrupted')">Продолжить запрос</button></p>
    <section class="assistant-thread" aria-label="История диалога" aria-live="polite">
      <button v-if="state.earlierCursor" class="assistant-button assistant-thread__earlier" type="button" :disabled="state.loadingEarlier" @click="emit('loadEarlier')">{{ state.loadingEarlier ? 'Загружаю…' : 'Показать более ранние сообщения' }}</button>
      <div v-if="state.loading && !state.events.length" class="empty-state" role="status">Загружаю диалог…</div>
      <template v-for="event in state.events" :key="event.id">
        <AssistantMessage :event="event" />
        <AssistantActionCard v-if="event.part.type === 'action' && actionEvents.get(event.part.actionId)?.event.id === event.id" :action="actionEvents.get(event.part.actionId)!.action" :busy="state.decidingActionId === event.part.actionId" @decide="forwardDecision" />
      </template>
      <AssistantActionCard v-if="state.pendingAction && !renderedActionIds.has(state.pendingAction.id)" :action="state.pendingAction" :busy="state.decidingActionId === state.pendingAction.id" @decide="forwardDecision" />
      <div v-if="!state.events.length && !state.loading" class="assistant-empty">Спросите, где лежит вещь, или попросите изменить инвентарь.</div>
    </section>
    <form class="assistant-composer" @submit.prevent="send">
      <label for="assistant-message">Сообщение помощнику</label>
      <textarea id="assistant-message" v-model="draft" rows="3" maxlength="2000" placeholder="Например: найди шестерню 18T и покажи содержимое коробки" :disabled="busy || !!state.pendingAction || state.sending" />
      <div class="assistant-composer__footer"><span class="muted">{{ state.pendingAction ? 'Сначала решите, применять ли изменение.' : busy ? 'Дождитесь ответа на текущий запрос.' : 'Быстрый поиск остаётся в разделе «Поиск».' }}</span><button class="assistant-button assistant-button--primary" type="submit" :disabled="!draft.trim() || busy || !!state.pendingAction || state.sending">{{ state.sending ? 'Отправляю…' : 'Отправить' }}</button></div>
    </form>
  </main>
</template>
