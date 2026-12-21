<script setup lang="ts">
import type { Theme } from '@gde/contracts'
import type { ThemeState } from '@gde/api-client'

const props = defineProps<{ state: ThemeState }>()
const emit = defineEmits<{ choose: [theme: Theme] }>()

function toggle(): void {
  emit('choose', props.state.theme === 'pipboy' ? 'classic' : 'pipboy')
}
</script>

<template>
  <div class="theme-control">
    <button type="button" class="theme-toggle" :aria-label="state.theme === 'pipboy' ? 'Выключить оформление Pip-Boy' : 'Включить оформление Pip-Boy'" :aria-pressed="state.theme === 'pipboy'" :disabled="state.saving" title="Оформление общее для этого каталога" @click="toggle">
      <span class="theme-toggle__lamp" aria-hidden="true" />
      Pip-Boy
    </button>
    <div v-if="state.failedChoice" class="theme-save-error" role="alert">
      <span>Тема не сохранена.</span>
      <button type="button" :disabled="state.saving" @click="emit('choose', state.failedChoice)">Повторить</button>
    </div>
  </div>
</template>
