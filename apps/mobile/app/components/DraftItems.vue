<script setup lang="ts">
import type { ItemInput } from '@gde/contracts'

type DraftRow = { name: string; details: string }

const props = defineProps<{ items: ItemInput[]; saving?: boolean }>()
const emit = defineEmits<{ save: [items: ItemInput[]] }>()
const rows = ref<DraftRow[]>([])

watch(() => props.items, (items) => {
  rows.value = items.map((item) => ({ name: item.name, details: item.details ?? '' }))
}, { immediate: true })

function addRow(): void {
  rows.value.push({ name: '', details: '' })
}

function save(): void {
  const items = rows.value
    .map((item) => ({ name: item.name.trim(), details: item.details.trim() || null }))
    .filter((item) => item.name.length > 0)
  emit('save', items)
}
</script>

<template>
  <form class="form-stack" @submit.prevent="save">
    <div v-for="(row, index) in rows" :key="index" class="draft-row">
      <div class="form-stack">
        <label :for="`draft-name-${index}`">Название</label>
        <UInput :id="`draft-name-${index}`" v-model="row.name" :data-testid="`draft-name-${index}`" maxlength="200" />
      </div>
      <div class="form-stack">
        <label :for="`draft-details-${index}`">Детали</label>
        <UInput :id="`draft-details-${index}`" v-model="row.details" :data-testid="`draft-details-${index}`" maxlength="300" />
      </div>
      <UButton type="button" color="error" variant="ghost" size="sm" :data-testid="`draft-remove-${index}`" :aria-label="`Удалить строку ${index + 1}`" @click="rows.splice(index, 1)">Убрать</UButton>
    </div>
    <div class="section-actions">
      <UButton type="button" variant="outline" @click="addRow">Добавить строку</UButton>
      <UButton type="submit" :loading="saving" :disabled="saving">Сохранить вещи</UButton>
    </div>
  </form>
</template>
