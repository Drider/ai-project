<script setup lang="ts">
import type { ApiClient } from '@gde/api-client'
import type { StorageStatus } from '@gde/contracts'

const props = defineProps<{ api?: Pick<ApiClient, 'getStorageStatus'> }>()
const status = ref<StorageStatus | null>(null)
const loading = ref(false)
const errorMessage = ref('')
const gib = 1024 ** 3

function formatBytes(bytes: number): string {
  const unit = bytes >= gib ? 'ГиБ' : 'МиБ'
  const divisor = bytes >= gib ? gib : 1024 ** 2
  return `${new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 1 }).format(bytes / divisor)} ${unit}`
}

async function refresh(): Promise<void> {
  if (loading.value) return
  loading.value = true
  errorMessage.value = ''
  try {
    const api = props.api ?? useNuxtApp().$api
    status.value = await api.getStorageStatus()
  } catch (error) {
    errorMessage.value = error instanceof Error ? error.message : 'Не удалось узнать объём фотографий.'
  } finally {
    loading.value = false
  }
}

onMounted(() => void refresh())
defineExpose({ refresh })
</script>

<template>
  <section v-if="status || errorMessage" class="storage-notice" :class="{ 'storage-notice--warning': status?.warning }" aria-live="polite">
    <template v-if="status">
      <p class="storage-usage">Фотографии занимают {{ formatBytes(status.usedBytes) }}.</p>
      <p v-if="status.warning" class="storage-advice">Хранилище приближается к лимиту. Можно удалить ненужные фотографии в карточках коробок.</p>
    </template>
    <p v-if="errorMessage" class="error-text" role="alert">{{ errorMessage }}</p>
    <UButton v-if="errorMessage" size="sm" variant="outline" :loading="loading" @click="refresh">Повторить</UButton>
  </section>
</template>
