import { defineConfig } from 'tsdown'

export default defineConfig({
  entry: ['src/server.ts'],
  format: 'esm',
  platform: 'node',
  shims: true,
  deps: {
    alwaysBundle: ['@gde/contracts'],
    neverBundle: ['better-sqlite3'],
  },
})
