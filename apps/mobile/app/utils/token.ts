import { SecureStoragePlugin } from 'capacitor-secure-storage-plugin'

const TOKEN_KEY = 'gde-token'

export async function loadToken(): Promise<string | null> {
  try {
    const result = await SecureStoragePlugin.get({ key: TOKEN_KEY })
    return result.value || null
  } catch {
    return null
  }
}

export async function saveToken(token: string): Promise<void> {
  await SecureStoragePlugin.set({ key: TOKEN_KEY, value: token })
}

export async function clearToken(): Promise<void> {
  try {
    await SecureStoragePlugin.remove({ key: TOKEN_KEY })
  } catch {
    // Missing storage entry is already cleared.
  }
}
