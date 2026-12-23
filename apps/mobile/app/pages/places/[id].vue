<script setup lang="ts">
import { ApiRequestError, removeItemById, removePhotoFromItemById, replaceItemById, selectRecentPhotoIds } from '@gde/api-client'
import type { Item, ItemInput, PlaceDetails } from '@gde/contracts'
import { takePhoto } from '../../utils/camera'
import { uploadPendingPhoto as uploadPendingPhotoState } from '../../utils/pending-photo'

type EditableItem = Omit<Item, 'details'> & { details: string }

const route = useRoute()
const { $api } = useNuxtApp()
const placeId = computed(() => Number(route.params.id))
const place = ref<PlaceDetails | null>(null)
const items = ref<EditableItem[]>([])
const restoredCapture = useState<{ placeId: number; photo: Blob } | null>('restored-camera-photo', () => null)
const pendingCapture = useState<{ placeId: number; blob: Blob } | null>('pending-camera-photo', () => null)
const pendingCaptureUrl = ref('')
const storageWarning = ref<{ refresh: () => Promise<void> } | null>(null)
const sessionPhotoIds = ref<number[]>([])
const recognitionPhotoIds = ref<number[]>([])
const drafts = ref<ItemInput[]>([])
const manualName = ref('')
const manualDetails = ref('')
const loading = ref(false)
const initialPlaceLoaded = ref(false)
const cameraBusy = ref(false)
const uploadBusy = ref(false)
const recognizing = ref(false)
const savingItems = ref(false)
const savingItemId = ref<number | null>(null)
const uploadingItemPhoto = ref(false)
const itemPhotoInput = ref<HTMLInputElement | null>(null)
const pageError = ref('')
const cameraError = ref('')
const photoError = ref('')
const recognitionError = ref('')
const itemsError = ref('')
const selectedItem = ref<Item | null>(null)
const itemMode = ref<'view' | 'edit' | 'confirmDelete'>('view')
const itemDraft = reactive({ name: '', details: '' })
const deletingItem = ref(false)
const itemDialog = ref<HTMLDialogElement | null>(null)
let loadSequence = 0

function showItem(item: Item): void {
  selectedItem.value = item
  itemMode.value = 'view'
  itemDialog.value?.showModal()
}

function openItem(item: Item, mode: 'view' | 'edit' = 'view'): void {
  selectedItem.value = item
  itemMode.value = mode
  if (mode === 'edit') Object.assign(itemDraft, { name: item.name, details: item.details ?? '' })
  itemDialog.value?.showModal()
}

function requestItemDelete(item: Item, from: 'card' | 'view' = 'card'): void {
  selectedItem.value = item
  itemMode.value = 'confirmDelete'
  itemDeleteReturnMode.value = from === 'view' ? 'view' : 'closed'
  itemsError.value = ''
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
  const sequence = ++loadSequence
  loading.value = true
  pageError.value = ''
  try {
    const loadedPlace = await $api.getPlace(placeId.value)
    if (sequence !== loadSequence) return
    place.value = loadedPlace
    items.value = place.value.items.map((item) => ({ ...item, details: item.details ?? '' }))
  } catch (error) {
    if (sequence !== loadSequence) return
    pageError.value = error instanceof ApiRequestError ? error.message : 'Не удалось загрузить коробку.'
  } finally {
    if (sequence === loadSequence) loading.value = false
  }
}

async function uploadPendingPhoto(): Promise<void> {
  const capture = pendingCapture.value
  if (!capture || uploadBusy.value) return
  uploadBusy.value = true
  photoError.value = ''
  try {
    const result = await uploadPendingPhotoState(pendingCapture, (placeId, photo) => $api.uploadPhoto(placeId, photo))
    if (result.status === 'failed') {
      photoError.value = result.error instanceof ApiRequestError ? result.error.message : 'Не удалось загрузить фото.'
      return
    }
    if (result.status === 'empty') return

    const photoId = result.photoId
    sessionPhotoIds.value.push(photoId)
    await loadPlace()
    await storageWarning.value?.refresh()
  } catch (error) {
    photoError.value = error instanceof ApiRequestError ? error.message : 'Не удалось загрузить фото.'
  } finally {
    uploadBusy.value = false
  }
}

async function capture(): Promise<void> {
  if (!place.value || cameraBusy.value || pendingCapture.value) return
  cameraBusy.value = true
  cameraError.value = ''
  try {
    const photo = await takePhoto(place.value.id)
    if (!photo) return
    pendingCapture.value = { placeId: place.value.id, blob: photo }
  } catch (error) {
    cameraError.value = error instanceof Error ? error.message : 'Не удалось открыть камеру.'
  } finally {
    cameraBusy.value = false
  }
}

async function recognize(): Promise<void> {
  if (!place.value || recognizing.value) return
  recognitionPhotoIds.value = selectRecentPhotoIds(sessionPhotoIds.value.length ? sessionPhotoIds.value : place.value.photoIds)
  if (!recognitionPhotoIds.value.length) {
    recognitionError.value = 'Сначала добавьте фотографию коробки.'
    return
  }
  recognizing.value = true
  recognitionError.value = ''
  try {
    drafts.value = await $api.recognize(place.value.id, recognitionPhotoIds.value)
    if (!drafts.value.length) recognitionError.value = 'Вещи не распознаны. Добавьте их вручную.'
  } catch (error) {
    recognitionError.value = error instanceof ApiRequestError ? error.message : 'Не удалось распознать фото.'
  } finally {
    recognizing.value = false
  }
}

async function saveDrafts(itemsToSave: ItemInput[]): Promise<void> {
  if (!place.value || savingItems.value) return
  const validItems = itemsToSave.map((item) => ({
    name: item.name.trim(),
    details: item.details?.trim() || null,
  })).filter((item) => item.name.length > 0)
  if (!validItems.length) {
    itemsError.value = 'Добавьте хотя бы одну вещь с названием.'
    return
  }
  savingItems.value = true
  itemsError.value = ''
  try {
    await $api.addItems(place.value.id, validItems)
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
  if (!item) return
  if (savingItemId.value !== null) return
  savingItemId.value = item.id
  itemsError.value = ''
  try {
    const updated = await $api.updateItem(item.id, { name: itemDraft.name.trim(), details: itemDraft.details.trim() || null })
    items.value = replaceItemById(items.value, { ...updated, details: updated.details ?? '' })
    if (place.value) place.value.items = replaceItemById(place.value.items, updated)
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
    items.value = removeItemById(items.value, itemId)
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
    items.value = removePhotoFromItemById(items.value, itemId, photoId)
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
    items.value = replaceItemById(items.value, { ...updated, details: updated.details ?? '' })
    if (place.value) place.value.items = replaceItemById(place.value.items, updated)
    selectedItem.value = updated
    await storageWarning.value?.refresh()
  } catch (error) {
    itemsError.value = error instanceof ApiRequestError ? error.message : 'Не удалось загрузить фото вещи.'
  } finally {
    uploadingItemPhoto.value = false
  }
}

watch(restoredCapture, (captureResult) => {
  if (!captureResult || captureResult.placeId !== placeId.value) return
  pendingCapture.value = { placeId: captureResult.placeId, blob: captureResult.photo }
  restoredCapture.value = null
}, { immediate: true })

watch([pendingCapture, placeId, initialPlaceLoaded], ([capture, currentPlaceId, hasLoadedPlace]) => {
  if (pendingCaptureUrl.value) URL.revokeObjectURL(pendingCaptureUrl.value)
  pendingCaptureUrl.value = ''
  if (!capture || capture.placeId !== currentPlaceId) return
  pendingCaptureUrl.value = URL.createObjectURL(capture.blob)
  if (hasLoadedPlace) void uploadPendingPhoto()
}, { immediate: true })

onMounted(async () => {
  await loadPlace()
  initialPlaceLoaded.value = true
})
onBeforeUnmount(() => {
  if (pendingCaptureUrl.value) URL.revokeObjectURL(pendingCaptureUrl.value)
})
</script>

<template>
  <main class="mx-auto grid w-full max-w-xl gap-4 px-4 pb-8">
    <header class="flex items-end justify-between gap-3">
      <div>
        <NuxtLink to="/places" class="text-sm text-primary no-underline">← Все коробки</NuxtLink>
        <h1 class="mt-2 text-3xl font-semibold">{{ place?.name ?? 'Коробка' }}</h1>
        <p v-if="place" class="mb-0 text-sm text-muted">{{ place.location }}<span v-if="place.hint"> · {{ place.hint }}</span></p>
      </div>
      <UButton to="/" variant="outline">Поиск</UButton>
    </header>

    <PhotoStorageWarning ref="storageWarning" />
    <p v-if="pageError" class="text-sm text-error" role="alert">{{ pageError }}</p>
    <p v-else-if="loading && !place" class="rounded-xl bg-elevated p-4 text-sm text-muted" role="status">Загружаю коробку…</p>
    <PendingPhotoUpload
      v-if="pendingCapture?.placeId === placeId && pendingCaptureUrl"
      :src="pendingCaptureUrl"
      :loading="uploadBusy"
      :error="photoError"
      @retry="uploadPendingPhoto"
    />

    <template v-if="place">
      <UCard>
        <h2 class="mb-3 text-xl font-semibold">Вещи в коробке</h2>
        <p v-if="items.length === 0" class="rounded-xl bg-elevated p-3 text-sm text-muted">Список пока пуст.</p>
        <div v-else class="grid gap-3">
          <div v-for="item in items" :key="item.id" class="item-overview border-b border-default pb-3 last:border-0">
            <PlaceItemCard :item="item" @view="openItem(item)" @edit="openItem(item, 'edit')" @request-delete="requestItemDelete(item)" />
          </div>
        </div>
        <form class="mt-4 grid gap-3 border-t border-default pt-4" @submit.prevent="addManualItem">
          <h3 class="mb-0 font-semibold">Добавить вещь вручную</h3>
          <div class="grid gap-1"><label for="manual-name" class="text-sm font-medium">Название</label><UInput id="manual-name" v-model="manualName" maxlength="200" required :disabled="savingItems" /></div>
          <div class="grid gap-1"><label for="manual-details" class="text-sm font-medium">Детали</label><UInput id="manual-details" v-model="manualDetails" maxlength="300" :disabled="savingItems" /></div>
          <p v-if="itemsError" class="m-0 text-sm text-error" role="alert">{{ itemsError }}</p>
          <UButton type="submit" :loading="savingItems" :disabled="savingItems || !manualName.trim()">Добавить вещь</UButton>
        </form>
      </UCard>

      <dialog ref="itemDialog" class="item-details-dialog" aria-label="Подробности о вещи" @cancel="preventDeleteDialogClose">
        <article v-if="selectedItem" class="item-details-dialog__content">
          <button type="button" class="item-details-dialog__close" aria-label="Закрыть" :disabled="deletingItem" @click="itemDialog?.close()">×</button>
          <template v-if="itemMode === 'view'">
          <h2>{{ selectedItem.name }}</h2>
          <p>{{ selectedItem.details || 'Подробности не добавлены.' }}</p>
          <div v-if="selectedItem.photoIds?.length" class="item-details-dialog__photos">
            <ItemPhoto v-for="photoId in selectedItem.photoIds" :key="photoId" :item-id="selectedItem.id" :id="photoId" :alt="`Фото вещи «${selectedItem.name}»`" />
          </div>
          <div class="item-details-dialog__actions"><UButton @click="openItem(selectedItem, 'edit')">Редактировать</UButton><UButton color="error" variant="ghost" @click="requestItemDelete(selectedItem, 'view')">Удалить</UButton></div>
          </template>
          <template v-else-if="itemMode === 'edit'">
            <h2>Редактировать вещь</h2>
            <UInput v-model="itemDraft.name" maxlength="200" aria-label="Название" />
            <UTextarea v-model="itemDraft.details" maxlength="300" aria-label="Детали" />
            <div class="item-editor__photos">
              <ItemPhoto v-for="photoId in selectedItem.photoIds" :key="photoId" :item-id="selectedItem.id" :id="photoId" :alt="`Фото вещи «${selectedItem.name}»`" />
              <input ref="itemPhotoInput" type="file" accept="image/jpeg,image/png,image/webp" hidden @change="uploadItemPhoto">
              <UButton type="button" variant="outline" :loading="uploadingItemPhoto" :disabled="uploadingItemPhoto || savingItemId !== null" @click="itemPhotoInput?.click()">Добавить фото</UButton>
            </div>
            <p v-if="itemsError" class="text-error" role="alert">{{ itemsError }}</p>
            <div class="item-details-dialog__actions"><UButton :loading="savingItemId === selectedItem.id" @click="saveItem">Сохранить</UButton><UButton variant="ghost" @click="itemMode = 'view'">Отмена</UButton></div>
          </template>
          <template v-else>
            <h2>Удалить «{{ selectedItem.name }}»?</h2>
            <p v-if="itemsError" class="text-error" role="alert">{{ itemsError }}</p>
            <div class="item-details-dialog__actions"><UButton color="error" :loading="deletingItem" :disabled="deletingItem" @click="confirmItemDelete">Удалить</UButton><UButton variant="ghost" :disabled="deletingItem" data-item-delete-cancel @click="cancelItemDelete">Отмена</UButton></div>
          </template>
        </article>
      </dialog>

      <UCard>
        <div class="mb-4 flex flex-wrap items-center justify-between gap-3">
          <div><h2 class="mb-1 text-xl font-semibold">Фотографии</h2><p class="mb-0 text-xs text-muted">Фото отправляются модели для распознавания содержимого.</p></div>
          <UButton :loading="cameraBusy" :disabled="cameraBusy || uploadBusy || !!pendingCapture" @click="capture">Снять</UButton>
        </div>
        <p v-if="cameraError" class="mb-3 text-sm text-error" role="alert">{{ cameraError }}</p>
        <p v-if="place.photoIds.length === 0" class="rounded-xl bg-elevated p-3 text-sm text-muted">Добавьте первое фото коробки.</p>
        <div v-else class="grid grid-cols-2 gap-2">
          <PlacePhoto v-for="photoId in place.photoIds" :key="photoId" :id="photoId" :alt="`Фото коробки «${place.name}»`" />
        </div>
        <div class="mt-4 flex flex-wrap items-center gap-2">
          <UButton :loading="recognizing" :disabled="recognizing || cameraBusy || uploadBusy || !!pendingCapture" @click="recognize">Распознать вещи</UButton>
          <p v-if="recognitionError" class="m-0 text-sm text-error" role="alert">
            {{ recognitionError }}
            <UButton v-if="place.photoIds.length" variant="link" :disabled="recognizing" @click="recognize">Повторить</UButton>
          </p>
        </div>
      </UCard>

      <UCard v-if="drafts.length">
        <h2 class="mb-1 text-xl font-semibold">Проверьте распознанное</h2>
        <p class="mb-4 text-sm text-muted">Исправьте список перед сохранением.</p>
        <DraftItems :key="drafts.length" :items="drafts" :saving="savingItems" @save="saveDrafts" />
        <p v-if="itemsError" class="mt-3 text-sm text-error" role="alert">{{ itemsError }}</p>
      </UCard>

    </template>
  </main>
</template>
