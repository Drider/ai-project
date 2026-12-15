<script setup lang="ts">
defineProps<{
  src: string
  loading: boolean
  error: string
}>()

const emit = defineEmits<{ retry: [] }>()
</script>

<template>
  <UCard>
    <figure class="mb-3 overflow-hidden rounded-xl border border-default">
      <img :src="src" alt="Снимок, ожидающий загрузки" class="max-h-72 w-full object-contain">
      <figcaption class="p-2 text-xs text-muted">Снимок ещё не загружен</figcaption>
    </figure>
    <p v-if="error" class="mb-3 text-sm text-error" role="alert">{{ error }}</p>
    <UButton :loading="loading" :disabled="loading" @click="emit('retry')">Повторить загрузку</UButton>
  </UCard>
</template>
