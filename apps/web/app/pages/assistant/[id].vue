<script setup lang="ts">
const route = useRoute()
const assistant = useAssistant(String(route.params.id))
</script>
<template>
  <AssistantConversation v-if="assistant.state.value" :state="assistant.state.value" @send="assistant.send" @decide="assistant.decide" @load-earlier="assistant.loadEarlier" @retry="assistant.refresh" @retry-interrupted="assistant.retryInterrupted" />
</template>
