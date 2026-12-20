<script setup lang="ts">
import { ApiRequestError } from '@gde/api-client'
import { Capacitor } from '@capacitor/core'
import { takeAssistantPhoto } from '../../utils/camera'
const route = useRoute()
const { $api } = useNuxtApp()
const conversationId = String(route.params.id)
const assistant = useAssistant(conversationId)
const restoredPhoto = useState<{ conversationId: string; photo: Blob; question?: string } | null>('restored-assistant-photo', () => null)
const camera = Capacitor.isNativePlatform()
  ? (target: { photoIndex: number; photoCount: number; question: string }) => takeAssistantPhoto({ conversationId, ...target })
  : undefined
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
    <AssistantConversation v-if="assistant.state.value" :state="assistant.state.value" :take-photo="camera" :restored-photo="restoredPhoto?.conversationId === conversationId ? restoredPhoto.photo : null" :restored-question="restoredPhoto?.conversationId === conversationId ? restoredPhoto.question : null" @photo-consumed="restoredPhoto = null" @send="assistant.send" @send-photos="assistant.sendPhotos" @select-photo-candidate="assistant.selectPhotoCandidate" @decide="assistant.decide" @load-earlier="assistant.loadEarlier" @retry="assistant.refresh" @refresh="assistant.refresh" @retry-interrupted="assistant.retryInterrupted" @delete="removeConversation" />
  </div>
</template>
