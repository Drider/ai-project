import type { ApiClient } from '@gde/api-client'

declare module '#app' {
  interface NuxtApp {
    $api: ApiClient
    $saveToken: (token: string) => Promise<void>
    $clearToken: () => Promise<void>
  }
}

declare module 'vue' {
  interface ComponentCustomProperties {
    $api: ApiClient
    $saveToken: (token: string) => Promise<void>
    $clearToken: () => Promise<void>
  }
}

export {}
