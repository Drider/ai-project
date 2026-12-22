<script setup lang="ts">
import { ApiRequestError, removeItemById, removePhotoFromItemById, replaceItemById, selectRecentPhotoIds } from '@gde/api-client'
import type { Item, ItemInput, PlaceDetails, PlaceSummary } from '@gde/contracts'

type EditableItem = Omit<Item, 'details'> & { details: string }
type EditableDraft = Omit<ItemInput, 'details'> & { details: string }

const route = useRoute()
const { $api } = useNuxtApp()
const placeId = computed(() => Number(route.params.id))
const place = ref<PlaceDetails | null>(null)
const places = ref<PlaceSummary[]>([])
const editableItems = ref<EditableItem[]>([])
const details = reactive({ name: '', location: '', hint: '' })
const loading = ref(false)
const savingPlace = ref(false)
const recognizing = ref(false)
const savingItems = ref(false)
const savingItemId = ref<number | null>(null)
const pageError = ref('')
const placeError = ref('')
const photoError = ref('')
const recognizeError = ref('')
const itemsError = ref('')
const storageWarning = ref<{ refresh: () => Promise<void> } | null>(null)
const drafts = ref<EditableDraft[]>([])
const manualName = ref('')
const manualDetails = ref('')
const selectedItem = ref<Item | null>(null)
const itemDialog = ref<HTMLDialogElement | null>(null)

function showItem(item: Item): void {
  selectedItem.value = item
  itemDialog.value?.showModal()
}

async function loadPlace(): Promise<void> {
  loading.value = true
  pageError.value = ''
  try {
    const [detailsResponse, placesResponse] = await Promise.all([
      $api.getPlace(placeId.value),
      $api.listPlaces(),
    ])
    place.value = detailsResponse
    places.value = placesResponse
    details.name = place.value.name
    details.location = place.value.location
    details.hint = place.value.hint ?? ''
    editableItems.value = place.value.items.map((item) => ({ ...item, details: item.details ?? '' }))
  } catch (error) {
    pageError.value = error instanceof ApiRequestError ? error.message : 'Не удалось загрузить коробку.'
  } finally {
    loading.value = false
  }
}

async function savePlace(): Promise<void> {
  if (!place.value || savingPlace.value) return
  savingPlace.value = true
  placeError.value = ''
  try {
    place.value = await $api.updatePlace(place.value.id, {
      name: details.name.trim(),
      location: details.location.trim(),
      hint: details.hint.trim() || null,
    })
  } catch (error) {
    placeError.value = error instanceof ApiRequestError ? error.message : 'Не удалось сохранить коробку.'
  } finally {
    savingPlace.value = false
  }
}

async function deletePhoto(photoId: number): Promise<void> {
  photoError.value = ''
  try {
    await $api.deletePhoto(photoId)
    await loadPlace()
    await storageWarning.value?.refresh()
  } catch (error) {
    photoError.value = error instanceof ApiRequestError ? error.message : 'Не удалось удалить фото.'
  }
}

async function recognize(): Promise<void> {
  if (!place.value || recognizing.value || !place.value.photoIds.length) return
  recognizing.value = true
  recognizeError.value = ''
  try {
    const recognized = await $api.recognize(place.value.id, selectRecentPhotoIds(place.value.photoIds))
    drafts.value = recognized.map((item) => ({ ...item, details: item.details ?? '' }))
    if (!recognized.length) recognizeError.value = 'Не удалось распознать вещи. Можно добавить их вручную.'
  } catch (error) {
    recognizeError.value = error instanceof ApiRequestError ? error.message : 'Не удалось распознать фото.'
  } finally {
    recognizing.value = false
  }
}

function addDraft(): void {
  drafts.value.push({ name: '', details: '' })
}

async function saveDrafts(): Promise<void> {
  if (!place.value || savingItems.value) return
  const items = drafts.value
    .map((item) => ({ name: item.name.trim(), details: item.details?.trim() || null }))
    .filter((item) => item.name.length > 0)
  if (!items.length) {
    itemsError.value = 'Добавьте хотя бы одну вещь с названием.'
    return
  }
  savingItems.value = true
  itemsError.value = ''
  try {
    await $api.addItems(place.value.id, items)
    drafts.value = []
    await loadPlace()
  } catch (error) {
    itemsError.value = error instanceof ApiRequestError ? error.message : 'Не удалось сохранить вещи.'
  } finally {
    savingItems.value = false
  }
}

async function addManualItem(): Promise<void> {
  if (!place.value || savingItems.value || !manualName.value.trim()) return
  savingItems.value = true
  itemsError.value = ''
  try {
    await $api.addItems(place.value.id, [{ name: manualName.value.trim(), details: manualDetails.value.trim() || null }])
    manualName.value = ''
    manualDetails.value = ''
    await loadPlace()
  } catch (error) {
    itemsError.value = error instanceof ApiRequestError ? error.message : 'Не удалось добавить вещь.'
  } finally {
    savingItems.value = false
  }
}

async function saveItem(item: EditableItem): Promise<void> {
  if (savingItemId.value !== null) return
  savingItemId.value = item.id
  itemsError.value = ''
  try {
    const updated = await $api.updateItem(item.id, {
      name: item.name.trim(),
      details: item.details.trim() || null,
      placeId: item.placeId,
    })
    if (updated.placeId !== placeId.value) {
      editableItems.value = removeItemById(editableItems.value, updated.id)
      if (place.value) place.value.items = removeItemById(place.value.items, updated.id)
    } else {
      editableItems.value = replaceItemById(editableItems.value, { ...updated, details: updated.details ?? '' })
      if (place.value) place.value.items = replaceItemById(place.value.items, updated)
    }
  } catch (error) {
    itemsError.value = error instanceof ApiRequestError ? error.message : 'Не удалось сохранить вещь.'
  } finally {
    savingItemId.value = null
  }
}

async function deleteItem(itemId: number): Promise<void> {
  itemsError.value = ''
  try {
    await $api.deleteItem(itemId)
    await loadPlace()
  } catch (error) {
    itemsError.value = error instanceof ApiRequestError ? error.message : 'Не удалось удалить вещь.'
  }
}

async function deleteItemPhoto(itemId: number, photoId: number): Promise<void> {
  itemsError.value = ''
  try {
    await $api.deleteItemPhoto(itemId, photoId)
    if (place.value) place.value.items = removePhotoFromItemById(place.value.items, itemId, photoId)
    editableItems.value = removePhotoFromItemById(editableItems.value, itemId, photoId)
    await storageWarning.value?.refresh()
  } catch (error) {
    itemsError.value = error instanceof ApiRequestError ? error.message : 'Не удалось удалить фото вещи.'
  }
}

async function deletePlace(): Promise<void> {
  if (!place.value) return
  const confirmed = window.confirm(`Удалить «${place.value.name}», вещи и фото? Вернуть их не получится.`)
  if (!confirmed) return
  try {
    await $api.deletePlace(place.value.id)
    await navigateTo('/places')
  } catch (error) {
    pageError.value = error instanceof ApiRequestError ? error.message : 'Не удалось удалить коробку.'
  }
}

onMounted(() => void loadPlace())
</script>

<template>
  <main class="page">
    <div class="page-heading">
      <div>
        <NuxtLink to="/places" class="text-link">← Все коробки</NuxtLink>
        <h1>{{ place?.name ?? 'Коробка' }}</h1>
      </div>
      <UButton to="#items-heading" variant="outline">Содержимое</UButton>
    </div>

    <PhotoStorageWarning ref="storageWarning" />
    <p v-if="pageError" class="error-text" role="alert">{{ pageError }}</p>
    <p v-else-if="loading && !place" class="empty-state" role="status">Загружаю коробку…</p>

    <template v-if="place">
      <section class="panel" aria-labelledby="place-details-heading">
        <div class="section-title-row">
          <div class="place-summary">
            <h2 id="place-details-heading">О коробке</h2>
            <p class="place-summary__location">{{ place.location }}</p>
            <p v-if="place.hint" class="place-summary__hint">{{ place.hint }}</p>
          </div>
          <UButton color="error" variant="ghost" @click="deletePlace">Удалить коробку</UButton>
        </div>
        <details class="place-edit">
          <summary><span>Изменить сведения о коробке</span><span class="disclosure-arrow" aria-hidden="true"></span></summary>
          <form class="form-grid" @submit.prevent="savePlace">
            <div class="form-stack">
              <label for="place-name">Название</label>
              <UInput id="place-name" v-model="details.name" maxlength="100" required :disabled="savingPlace" />
            </div>
            <div class="form-stack">
              <label for="place-location">Где стоит</label>
              <UInput id="place-location" v-model="details.location" maxlength="200" required :disabled="savingPlace" />
            </div>
            <div class="form-stack form-grid__wide">
              <label for="place-hint">Подсказка</label>
              <UTextarea id="place-hint" v-model="details.hint" maxlength="300" :disabled="savingPlace" />
            </div>
            <p v-if="placeError" class="error-text form-grid__wide" role="alert">{{ placeError }}</p>
            <div class="form-grid__wide">
              <UButton type="submit" :loading="savingPlace" :disabled="savingPlace">Сохранить сведения</UButton>
            </div>
          </form>
        </details>
      </section>

      <section class="panel" aria-labelledby="items-heading">
        <h2 id="items-heading">Вещи в коробке</h2>
        <p v-if="editableItems.length === 0" class="empty-state">Список пока пуст.</p>
        <div v-else class="item-editor-list">
          <div v-for="item in editableItems" :key="item.id" class="item-editor">
            <div class="item-editor__overview">
              <button type="button" class="item-editor__summary" @click="showItem(item)">
                <ItemPhoto v-if="item.photoIds?.length" :item-id="item.id" :id="item.photoIds[0]!" :alt="`Фото вещи «${item.name}»`" />
                <h3 class="item-editor__name">{{ item.name }}</h3>
                <p v-if="item.details" class="item-editor__description">{{ item.details }}</p>
                <span class="item-editor__more">Подробнее</span>
              </button>
              <UButton
                size="sm"
                color="error"
                variant="ghost"
                :aria-label="`Удалить вещь «${item.name}»`"
                :disabled="savingItemId !== null"
                @click="deleteItem(item.id)"
              >Удалить</UButton>
            </div>
            <details class="item-editor__edit">
              <summary><span>Редактировать вещь</span><span class="disclosure-arrow" aria-hidden="true"></span></summary>
              <div class="item-editor__fields">
                <div class="form-stack">
                  <label :for="`item-name-${item.id}`">Название</label>
                  <UInput :id="`item-name-${item.id}`" v-model="item.name" maxlength="200" />
                </div>
                <div class="form-stack">
                  <label :for="`item-place-${item.id}`">Перенести в</label>
                  <select :id="`item-place-${item.id}`" v-model.number="item.placeId" class="native-select">
                    <option v-for="option in places" :key="option.id" :value="option.id">{{ option.name }}</option>
                  </select>
                </div>
                <div class="form-stack item-editor__details">
                  <label :for="`item-details-${item.id}`">Детали</label>
                  <textarea :id="`item-details-${item.id}`" v-model="item.details" class="native-textarea" maxlength="300" rows="3" />
                </div>
              </div>
              <div v-if="item.photoIds?.length" class="item-editor__photos" aria-label="Сохранённые фото вещи">
                <div v-for="photoId in item.photoIds" :key="photoId" class="item-editor__photo">
                  <ItemPhoto :item-id="item.id" :id="photoId" :alt="`Фото вещи «${item.name}»`" previewable />
                  <button
                    type="button"
                    class="item-editor__photo-delete"
                    :aria-label="`Удалить фото вещи «${item.name}»`"
                    :disabled="savingItemId !== null"
                    @click="deleteItemPhoto(item.id, photoId)"
                  >
                    <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h16M10 11v6m4-6v6M5 7l1 14h12l1-14M9 7V4h6v3" /></svg>
                  </button>
                </div>
              </div>
              <div class="item-editor__actions">
                <UButton size="sm" :loading="savingItemId === item.id" :disabled="savingItemId !== null" @click="saveItem(item)">Сохранить</UButton>
              </div>
            </details>
          </div>
        </div>

        <form class="manual-item-form" @submit.prevent="addManualItem">
          <h3>Добавить вещь вручную</h3>
          <div class="form-stack">
            <label for="manual-name">Название</label>
            <UInput id="manual-name" v-model="manualName" maxlength="200" required :disabled="savingItems" />
          </div>
          <div class="form-stack">
            <label for="manual-details">Детали</label>
            <UInput id="manual-details" v-model="manualDetails" maxlength="300" :disabled="savingItems" />
          </div>
          <p v-if="itemsError" class="error-text" role="alert">{{ itemsError }}</p>
          <UButton type="submit" :loading="savingItems" :disabled="savingItems || !manualName.trim()">Добавить вещь</UButton>
        </form>
      </section>

      <dialog ref="itemDialog" class="item-details-dialog" aria-label="Подробности о вещи">
        <article v-if="selectedItem" class="item-details-dialog__content">
          <button type="button" class="item-details-dialog__close" aria-label="Закрыть" @click="itemDialog?.close()">×</button>
          <h2>{{ selectedItem.name }}</h2>
          <p v-if="selectedItem.details">{{ selectedItem.details }}</p>
          <p v-else class="muted">Подробности не добавлены.</p>
          <div v-if="selectedItem.photoIds?.length" class="item-details-dialog__photos">
            <ItemPhoto v-for="photoId in selectedItem.photoIds" :key="photoId" :item-id="selectedItem.id" :id="photoId" :alt="`Фото вещи «${selectedItem.name}»`" previewable />
          </div>
        </article>
      </dialog>

      <section class="panel" aria-labelledby="photos-heading">
        <div class="section-title-row">
          <div>
            <h2 id="photos-heading">Фотографии</h2>
            <p class="muted">Фото передаются модели для распознавания содержимого.</p>
          </div>
        </div>
        <p v-if="photoError" class="error-text" role="alert">{{ photoError }}</p>
        <p v-if="place.photoIds.length === 0" class="empty-state">Фотографий пока нет.</p>
        <div v-else class="photo-grid">
          <div v-for="photoId in place.photoIds" :key="photoId" class="photo-tile">
            <PlacePhoto :id="photoId" :alt="`Фото коробки «${place.name}»`" />
            <UButton color="error" variant="ghost" size="sm" @click="deletePhoto(photoId)">Удалить фото</UButton>
          </div>
        </div>
        <div class="section-actions">
          <UButton :loading="recognizing" :disabled="recognizing || place.photoIds.length === 0" @click="recognize">Распознать вещи</UButton>
          <p v-if="recognizeError" class="error-text" role="alert">
            {{ recognizeError }}
            <UButton v-if="place.photoIds.length" variant="link" :disabled="recognizing" @click="recognize">Повторить распознавание</UButton>
          </p>
        </div>
      </section>

      <section v-if="drafts.length" class="panel" aria-labelledby="draft-heading">
        <div class="section-title-row">
          <div>
            <h2 id="draft-heading">Проверьте распознанное</h2>
            <p class="muted">Исправьте список перед сохранением.</p>
          </div>
          <UButton variant="outline" @click="addDraft">Добавить строку</UButton>
        </div>
        <div v-for="(draft, index) in drafts" :key="index" class="draft-row">
          <div class="form-stack">
            <label :for="`draft-name-${index}`">Название</label>
            <UInput :id="`draft-name-${index}`" v-model="draft.name" maxlength="200" />
          </div>
          <div class="form-stack">
            <label :for="`draft-details-${index}`">Детали</label>
            <UInput :id="`draft-details-${index}`" v-model="draft.details" maxlength="300" />
          </div>
          <UButton color="error" variant="ghost" :aria-label="`Удалить строку ${index + 1}`" @click="drafts.splice(index, 1)">Убрать</UButton>
        </div>
        <p v-if="itemsError" class="error-text" role="alert">{{ itemsError }}</p>
        <UButton :loading="savingItems" :disabled="savingItems" @click="saveDrafts">Сохранить вещи</UButton>
      </section>

    </template>
  </main>
</template>
