<script setup lang="ts">
import { ApiRequestError } from '@gde/api-client'
import type { PlaceInput, PlaceSummary } from '@gde/contracts'

const { $api } = useNuxtApp()
const places = ref<PlaceSummary[]>([])
const loading = ref(false)
const saving = ref(false)
const errorMessage = ref('')
const formError = ref('')
const name = ref('')
const location = ref('')
const hint = ref('')

async function loadPlaces(): Promise<void> {
  loading.value = true
  errorMessage.value = ''
  try {
    places.value = await $api.listPlaces()
  } catch (error) {
    errorMessage.value = error instanceof ApiRequestError ? error.message : 'Не удалось загрузить коробки.'
  } finally {
    loading.value = false
  }
}

async function createPlace(): Promise<void> {
  if (saving.value || !name.value.trim() || !location.value.trim()) return
  saving.value = true
  formError.value = ''
  const input: PlaceInput = { name: name.value.trim(), location: location.value.trim(), hint: hint.value.trim() || null }
  try {
    const place = await $api.createPlace(input)
    await navigateTo(`/places/${place.id}`)
  } catch (error) {
    formError.value = error instanceof ApiRequestError ? error.message : 'Не удалось создать коробку.'
  } finally {
    saving.value = false
  }
}

onMounted(() => void loadPlaces())
</script>

<template>
  <main class="page">
    <div class="page-heading">
      <div>
        <p class="eyebrow">Каталог</p>
        <h1>Коробки</h1>
      </div>
      <UButton to="/" variant="outline">Поиск</UButton>
    </div>

    <PhotoStorageWarning />

    <details class="panel place-create">
      <summary id="new-place-heading">
        <span class="place-create__icon" aria-hidden="true">+</span>
        Добавить коробку <span class="disclosure-arrow" aria-hidden="true"></span>
      </summary>
      <form class="form-grid" @submit.prevent="createPlace">
        <div class="form-stack">
          <label for="place-name">Название</label>
          <UInput id="place-name" v-model="name" maxlength="100" placeholder="Коробка RC" required :disabled="saving" />
        </div>
        <div class="form-stack">
          <label for="place-location">Где стоит</label>
          <UInput id="place-location" v-model="location" maxlength="200" placeholder="Шкаф в коридоре" required :disabled="saving" />
        </div>
        <div class="form-stack form-grid__wide">
          <label for="place-hint">Подсказка (необязательно)</label>
          <UTextarea id="place-hint" v-model="hint" maxlength="300" placeholder="Запчасти для радиоуправляемой модели" :disabled="saving" />
        </div>
        <p v-if="formError" class="error-text form-grid__wide" role="alert">{{ formError }}</p>
        <div class="form-grid__wide">
          <UButton type="submit" :loading="saving" :disabled="saving || !name.trim() || !location.trim()">Создать коробку</UButton>
        </div>
      </form>
    </details>

    <div v-if="errorMessage" class="action-error" role="alert">
      <p class="error-text">{{ errorMessage }}</p>
      <UButton variant="outline" :disabled="loading" @click="loadPlaces">Повторить загрузку</UButton>
    </div>
    <div v-else-if="loading" class="empty-state" role="status">Загружаю список…</div>
    <div v-else-if="places.length === 0" class="empty-state">Пока коробок нет. Добавьте первую выше.</div>
    <ul v-else class="place-grid">
      <li v-for="place in places" :key="place.id">
        <NuxtLink :to="`/places/${place.id}`" class="place-card">
          <span class="place-card__title">{{ place.name }}</span>
          <span>{{ place.location }}</span>
          <span class="muted">{{ place.itemCount }} вещей · {{ place.photoIds.length }} фото</span>
          <span v-if="place.hint" class="muted">{{ place.hint }}</span>
        </NuxtLink>
      </li>
    </ul>
  </main>
</template>
