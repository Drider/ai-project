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
const uploadingItemPhoto = ref(false)
const itemPhotoInput = ref<HTMLInputElement | null>(null)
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
const itemMode = ref<'view' | 'edit' | 'confirmDelete'>('view')
const itemDraft = reactive({ name: '', details: '', placeId: 0 })
const deletingItem = ref(false)
const selectedPlaceName = computed(() => places.value.find((option) => option.id === itemDraft.placeId)?.name ?? '')
const itemDialog = ref<HTMLDialogElement | null>(null)

function openItem(item: Item, mode: 'view' | 'edit' = 'view'): void {
  selectedItem.value = item
  itemMode.value = mode
  if (mode === 'edit') Object.assign(itemDraft, { name: item.name, details: item.details ?? '', placeId: item.placeId })
  itemDialog.value?.showModal()
}

function requestItemDelete(item: Item, from: 'card' | 'view' = 'card'): void {
  selectedItem.value = item
  itemsError.value = ''
  itemMode.value = 'confirmDelete'
  itemDeleteReturnMode.value = from === 'view' ? 'view' : 'closed'
  if (!itemDialog.value?.open) itemDialog.value?.showModal()
  void nextTick(() => itemDialog.value?.querySelector<HTMLButtonElement>('[data-item-delete-cancel]')?.focus())
}
const itemDeleteReturnMode = ref<'view' | 'closed'>('closed')

function cancelItemDelete(): void {
  if (deletingItem.value) return
  if (itemDeleteReturnMode.value === 'view') itemMode.value = 'view'
  else itemDialog.value?.close()
}

function preventDeleteDialogClose(event: Event): void {
  if (deletingItem.value) event.preventDefault()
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

async function saveItem(): Promise<void> {
  const item = selectedItem.value
  if (!item || savingItemId.value !== null || !itemDraft.name.trim()) return
  savingItemId.value = item.id
  itemsError.value = ''
  try {
    const updated = await $api.updateItem(item.id, {
      name: itemDraft.name.trim(),
      details: itemDraft.details.trim() || null,
      placeId: itemDraft.placeId,
    })
    if (updated.placeId !== placeId.value) {
      if (place.value) place.value.items = removeItemById(place.value.items, updated.id)
    } else {
      if (place.value) place.value.items = replaceItemById(place.value.items, updated)
    }
    selectedItem.value = updated
    itemMode.value = 'view'
  } catch (error) {
    itemsError.value = error instanceof ApiRequestError ? error.message : 'Не удалось сохранить вещь.'
  } finally {
    savingItemId.value = null
  }
}

async function confirmItemDelete(): Promise<void> {
  const item = selectedItem.value
  if (!item || deletingItem.value) return
  const itemId = item.id
  deletingItem.value = true
  itemsError.value = ''
  try {
    await $api.deleteItem(itemId)
    if (place.value) place.value.items = removeItemById(place.value.items, itemId)
    itemDialog.value?.close()
  } catch (error) {
    itemsError.value = error instanceof ApiRequestError ? error.message : 'Не удалось удалить вещь.'
  } finally {
    deletingItem.value = false
  }
}

async function deleteItemPhoto(itemId: number, photoId: number): Promise<void> {
  itemsError.value = ''
  try {
    await $api.deleteItemPhoto(itemId, photoId)
    if (place.value) place.value.items = removePhotoFromItemById(place.value.items, itemId, photoId)
    if (selectedItem.value?.id === itemId) selectedItem.value = { ...selectedItem.value, photoIds: selectedItem.value.photoIds?.filter((id) => id !== photoId) }
    await storageWarning.value?.refresh()
  } catch (error) {
    itemsError.value = error instanceof ApiRequestError ? error.message : 'Не удалось удалить фото вещи.'
  }
}

async function uploadItemPhoto(event: Event): Promise<void> {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  const item = selectedItem.value
  input.value = ''
  if (!file || !item || uploadingItemPhoto.value) return
  uploadingItemPhoto.value = true
  itemsError.value = ''
  try {
    const updated = await $api.uploadItemPhoto(item.id, file)
    if (place.value) place.value.items = replaceItemById(place.value.items, updated)
    selectedItem.value = updated
    await storageWarning.value?.refresh()
  } catch (error) {
    itemsError.value = error instanceof ApiRequestError ? error.message : 'Не удалось загрузить фото вещи.'
  } finally {
    uploadingItemPhoto.value = false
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
        <p v-if="!place.items.length" class="empty-state">Список пока пуст.</p>
        <div v-else class="place-item-list">
          <PlaceItemCard v-for="item in place.items" :key="item.id" :item="item" @view="openItem(item)" @edit="openItem(item, 'edit')" @request-delete="requestItemDelete(item)" />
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

      <dialog ref="itemDialog" class="item-details-dialog" aria-label="Вещь" @cancel="preventDeleteDialogClose">
        <article v-if="selectedItem" class="item-details-dialog__content">
          <button type="button" class="item-details-dialog__close" aria-label="Закрыть" :disabled="deletingItem" @click="itemDialog?.close()">×</button>
          <template v-if="itemMode === 'view'">
            <h2>{{ selectedItem.name }}</h2>
            <p>{{ selectedItem.details || 'Подробности не добавлены.' }}</p>
            <div v-if="selectedItem.photoIds?.length" class="item-details-dialog__photos">
            <ItemPhoto v-for="photoId in selectedItem.photoIds" :key="photoId" :item-id="selectedItem.id" :id="photoId" :alt="`Фото вещи «${selectedItem.name}»`" previewable />
            </div>
            <div v-if="selectedItem.photoIds?.length" class="item-editor__photos"><button v-for="photoId in selectedItem.photoIds" :key="photoId" type="button" @click="deleteItemPhoto(selectedItem!.id, photoId)">Удалить фото</button></div>
            <div class="item-details-dialog__actions"><UButton @click="openItem(selectedItem!, 'edit')">Редактировать</UButton><UButton color="error" variant="ghost" @click="requestItemDelete(selectedItem!, 'view')">Удалить</UButton></div>
          </template>
          <template v-else-if="itemMode === 'edit'">
            <h2>Редактировать вещь</h2>
            <label :for="`item-name-${selectedItem.id}`">Название</label><UInput :id="`item-name-${selectedItem.id}`" v-model="itemDraft.name" maxlength="200" required />
            <label for="item-place">Перенести в</label><select id="item-place" v-model.number="itemDraft.placeId" class="native-select"><option v-for="option in places" :key="option.id" :value="option.id">{{ option.name }}</option></select>
            <label for="item-details">Детали</label><textarea id="item-details" v-model="itemDraft.details" class="native-textarea" maxlength="300" rows="3" />
            <div class="item-editor__photos">
              <ItemPhoto v-for="photoId in selectedItem.photoIds" :key="photoId" :item-id="selectedItem.id" :id="photoId" :alt="`Фото вещи «${selectedItem.name}»`" previewable />
              <input ref="itemPhotoInput" type="file" accept="image/jpeg,image/png,image/webp" hidden @change="uploadItemPhoto">
              <UButton type="button" variant="outline" :loading="uploadingItemPhoto" :disabled="uploadingItemPhoto || savingItemId !== null" @click="itemPhotoInput?.click()">Добавить фото</UButton>
            </div>
            <p v-if="itemsError" class="error-text" role="alert">{{ itemsError }}</p>
            <div class="item-details-dialog__actions"><UButton :loading="savingItemId === selectedItem.id" :disabled="savingItemId !== null || !itemDraft.name.trim()" @click="saveItem">Сохранить</UButton><UButton variant="ghost" @click="itemMode = 'view'">Отмена</UButton></div>
          </template>
          <template v-else>
            <h2>Удалить «{{ selectedItem.name }}»?</h2>
            <p>Это действие нельзя отменить.</p>
            <p v-if="itemsError" class="error-text" role="alert">{{ itemsError }}</p>
            <div class="item-details-dialog__actions"><UButton color="error" :loading="deletingItem" :disabled="deletingItem" @click="confirmItemDelete">Удалить</UButton><UButton variant="ghost" :disabled="deletingItem" data-item-delete-cancel @click="cancelItemDelete">Отмена</UButton></div>
          </template>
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
