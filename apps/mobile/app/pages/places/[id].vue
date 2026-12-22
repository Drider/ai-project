<script setup lang="ts">
import { ApiRequestError, removePhotoFromItemById, replaceItemById, selectRecentPhotoIds } from '@gde/api-client'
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
const pageError = ref('')
const cameraError = ref('')
const photoError = ref('')
const recognitionError = ref('')
const itemsError = ref('')
const selectedItem = ref<Item | null>(null)
const itemDialog = ref<HTMLDialogElement | null>(null)
let loadSequence = 0

function showItem(item: Item): void {
  selectedItem.value = item
  itemDialog.value?.showModal()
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

async function saveItem(item: EditableItem): Promise<void> {
  if (savingItemId.value !== null) return
  savingItemId.value = item.id
  itemsError.value = ''
  try {
    const updated = await $api.updateItem(item.id, { name: item.name.trim(), details: item.details.trim() || null })
    items.value = replaceItemById(items.value, { ...updated, details: updated.details ?? '' })
    if (place.value) place.value.items = replaceItemById(place.value.items, updated)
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
    items.value = removePhotoFromItemById(items.value, itemId, photoId)
    await storageWarning.value?.refresh()
  } catch (error) {
    itemsError.value = error instanceof ApiRequestError ? error.message : 'Не удалось удалить фото вещи.'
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
            <details class="item-edit-details">
              <summary>
                <ItemPhoto v-if="item.photoIds?.length" :item-id="item.id" :id="item.photoIds[0]!" :alt="`Фото вещи «${item.name}»`" />
                <span class="item-edit-details__text" @click.stop="showItem(item)">
                  <span class="item-edit-details__name">{{ item.name }}</span>
                  <span v-if="item.details" class="item-edit-details__description">{{ item.details }}</span>
                </span>
                <span class="item-edit-details__action">Редактировать <span class="disclosure-arrow" aria-hidden="true"></span></span>
              </summary>
              <div class="grid gap-3 pb-3">
                <div class="grid gap-1"><label :for="`item-name-${item.id}`" class="text-xs font-medium">Название</label><UInput :id="`item-name-${item.id}`" v-model="item.name" maxlength="200" /></div>
                <div class="grid gap-1"><label :for="`item-details-${item.id}`" class="text-xs font-medium">Детали</label><UInput :id="`item-details-${item.id}`" v-model="item.details" maxlength="300" /></div>
                <div v-if="item.photoIds?.length" class="flex flex-wrap gap-2" aria-label="Сохранённые фото вещи"><div v-for="photoId in item.photoIds" :key="photoId" class="grid justify-items-start gap-1"><ItemPhoto :item-id="item.id" :id="photoId" :alt="`Фото вещи «${item.name}»`" /><UButton size="xs" color="error" variant="ghost" :disabled="savingItemId !== null" @click="deleteItemPhoto(item.id, photoId)">Удалить фото вещи</UButton></div></div>
                <div class="flex gap-2"><UButton size="sm" :loading="savingItemId === item.id" :disabled="savingItemId !== null" @click="saveItem(item)">Сохранить</UButton><UButton size="sm" color="error" variant="ghost" :disabled="savingItemId !== null" @click="deleteItem(item.id)">Удалить</UButton></div>
              </div>
            </details>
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

      <dialog ref="itemDialog" class="item-details-dialog" aria-label="Подробности о вещи">
        <article v-if="selectedItem" class="item-details-dialog__content">
          <button type="button" class="item-details-dialog__close" aria-label="Закрыть" @click="itemDialog?.close()">×</button>
          <h2>{{ selectedItem.name }}</h2>
          <p v-if="selectedItem.details">{{ selectedItem.details }}</p>
          <p v-else class="text-sm text-muted">Подробности не добавлены.</p>
          <div v-if="selectedItem.photoIds?.length" class="item-details-dialog__photos">
            <ItemPhoto v-for="photoId in selectedItem.photoIds" :key="photoId" :item-id="selectedItem.id" :id="photoId" :alt="`Фото вещи «${selectedItem.name}»`" />
          </div>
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
