<script setup lang="ts">
import { ApiRequestError } from '@gde/api-client'
const route = useRoute()
const { $api } = useNuxtApp()
const assistant = useAssistant(String(route.params.id))
const deleting = ref(false)
const deleteError = ref('')
async function removeConversation() {
  if (deleting.value || !window.confirm('Удалить диалог и его фотографии? Это действие нельзя отменить.')) return
  deleting.value = true
  deleteError.value = ''
  try {
    await $api.deleteConversation(String(route.params.id))
    await navigateTo('/assistant')
  } catch (error) {
    deleteError.value = error instanceof ApiRequestError ? error.message : 'Не удалось удалить диалог.'
  } finally { deleting.value = false }
}
</script>
<template>
  <div>
    <p v-if="deleteError" class="assistant-error" role="alert">{{ deleteError }}</p>
    <AssistantConversation v-if="assistant.state.value" :state="assistant.state.value" @send="assistant.send" @send-photos="assistant.sendPhotos" @select-photo-candidate="assistant.selectPhotoCandidate" @decide="assistant.decide" @load-earlier="assistant.loadEarlier" @retry="assistant.refresh" @refresh="assistant.refresh" @retry-interrupted="assistant.retryInterrupted" @delete="removeConversation" />
  </div>
</template>
