<script setup lang="ts">
import { ApiRequestError } from '@gde/api-client'
import type { ConversationSummary } from '@gde/contracts'
const { $api } = useNuxtApp()
const conversations = ref<ConversationSummary[]>([])
const cursor = ref<string | null>(null)
const loading = ref(false)
const creating = ref(false)
const error = ref('')
async function load(): Promise<void> {
  loading.value = true; error.value = ''
  try { const page = await $api.listConversations({ cursor: undefined, limit: 50 }); conversations.value = page.items; cursor.value = page.nextCursor }
  catch (cause) { error.value = cause instanceof ApiRequestError ? cause.message : 'Не удалось загрузить диалоги.' }
  finally { loading.value = false }
}
async function earlier(): Promise<void> {
  if (!cursor.value || loading.value) return
  loading.value = true
  try { const page = await $api.listConversations({ cursor: cursor.value, limit: 50 }); conversations.value.push(...page.items); cursor.value = page.nextCursor }
  catch (cause) { error.value = cause instanceof ApiRequestError ? cause.message : 'Не удалось загрузить диалоги.' }
  finally { loading.value = false }
}
async function create(): Promise<void> {
  if (creating.value) return
  creating.value = true; error.value = ''
  try { const conversation = await $api.createConversation(); await navigateTo('/assistant/' + conversation.id) }
  catch (cause) { error.value = cause instanceof ApiRequestError ? cause.message : 'Не удалось создать диалог.' }
  finally { creating.value = false }
}
onMounted(() => void load())
</script>

<template>
  <main class="page assistant-list">
    <header class="page-heading"><div><p class="eyebrow">Инвентарь под рукой</p><h1>Помощник</h1><p class="lead">Найдите вещи, уточните детали или подготовьте изменение инвентаря.</p></div><button class="assistant-button assistant-button--primary" :disabled="creating" @click="create">{{ creating ? 'Создаю…' : 'Новый диалог' }}</button></header>
    <p v-if="error" class="assistant-error" role="alert">{{ error }}</p>
    <p v-if="loading && !conversations.length" class="empty-state" role="status">Загружаю диалоги…</p>
    <p v-else-if="!conversations.length" class="assistant-empty">Начните диалог с помощником. Общая история будет доступна и в браузере, и на телефоне.</p>
    <ul v-else class="assistant-list__items">
      <li v-for="conversation in conversations" :key="conversation.id">
        <NuxtLink :to="'/assistant/' + conversation.id" class="assistant-list__link">
          <strong>{{ conversation.title }}</strong><span>{{ new Date(conversation.updatedAt).toLocaleString() }}</span>
          <span v-if="conversation.pendingActionId" class="assistant-list__pending">Ждёт подтверждения</span>
        </NuxtLink>
      </li>
    </ul>
    <button v-if="cursor" class="assistant-button" :disabled="loading" @click="earlier">{{ loading ? 'Загружаю…' : 'Показать более ранние диалоги' }}</button>
  </main>
</template>
