// Run inside the built API image. All data and credentials below are synthetic.
// Checks the first-release migration and backup without calling model providers.
import { strict as assert } from 'node:assert'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn, execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
const require = createRequire('/app/package.json')
const Database = require('better-sqlite3')
const dataDir = mkdtempSync(join(tmpdir(), 'assistant-release-'))
const path = join(dataDir, 'inventory.sqlite')
const original = new Database(path)
original.exec(`
 CREATE TABLE places (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, location TEXT NOT NULL, hint TEXT, created_at TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL DEFAULT '');
 CREATE TABLE items (id INTEGER PRIMARY KEY AUTOINCREMENT, place_id INTEGER NOT NULL REFERENCES places(id) ON DELETE CASCADE, name TEXT NOT NULL, details TEXT, created_at TEXT NOT NULL DEFAULT '');
 CREATE TABLE photos (id INTEGER PRIMARY KEY AUTOINCREMENT, place_id INTEGER NOT NULL REFERENCES places(id) ON DELETE CASCADE, file_name TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL DEFAULT '');
 CREATE INDEX items_place_id_idx ON items(place_id, id);
 CREATE INDEX photos_place_id_idx ON photos(place_id, id);
 INSERT INTO places (name, location) VALUES ('Release fixture', 'Test shelf');
 INSERT INTO items (place_id, name) VALUES (1, 'Release item');
 PRAGMA user_version=1;
`)
original.close()
const token = 'release-preflight-token-123456789012345'
const child = spawn(process.execPath, ['dist/server.mjs'], { env: { ...process.env, DATA_DIR: dataDir, PORT: '3000', APP_ACCESS_TOKEN: token, ASSISTANT_ENABLED: 'false', LLM_BASE_URL: 'https://unused.invalid/v1', LLM_API_KEY: 'unused', LLM_TEXT_MODEL: 'unused', LLM_VISION_MODEL: 'unused' }, stdio: ['ignore', 'pipe', 'pipe'] })
let logs = ''
child.stdout.on('data', data => { logs += data })
child.stderr.on('data', data => { logs += data })
try {
 let health
 for (let attempt = 0; attempt < 120; attempt++) {
   try { health = await fetch('http://127.0.0.1:3000/api/health'); if (health.ok) break } catch {}
   if (child.exitCode !== null) throw new Error('API exited: ' + logs)
   await new Promise(resolve => setTimeout(resolve, 250))
 }
 assert(health?.ok, 'API must become healthy')
 assert.equal((await fetch('http://127.0.0.1:3000/api/places')).status, 401)
 const headers = { Authorization: 'Bearer ' + token }
 const places = await fetch('http://127.0.0.1:3000/api/places', { headers })
 assert.equal(places.status, 200)
 const appearance = await fetch('http://127.0.0.1:3000/api/settings/appearance', { headers })
 assert.equal(appearance.status, 200)
 assert.equal(appearance.headers.get('cache-control'), 'no-store')
 assert.deepEqual(await appearance.json(), { theme: 'classic' })
 const changedAppearance = await fetch('http://127.0.0.1:3000/api/settings/appearance', {
   method: 'PATCH', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ theme: 'pipboy' }),
 })
 assert.equal(changedAppearance.status, 200)
 assert.deepEqual(await changedAppearance.json(), { theme: 'pipboy' })
 const db = new Database(path, { readonly: true })
 assert.equal(db.pragma('user_version', { simple: true }), 10)
 assert.equal(db.pragma('integrity_check', { simple: true }), 'ok')
 assert.equal(db.prepare('SELECT name FROM items WHERE id=1').get().name, 'Release item')
 assert.equal(db.prepare('SELECT name FROM places WHERE id=1').get().name, 'Release fixture')
 assert.equal(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='ai_daily_usage'").get().name, 'ai_daily_usage')
 assert.equal(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='ai_attempts'").get().name, 'ai_attempts')
 assert.equal(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='item_photos'").get().name, 'item_photos')
 assert.equal(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='photo_item_actions'").get().name, 'photo_item_actions')
 assert.equal(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='photo_file_deletions'").get().name, 'photo_file_deletions')
 assert.equal(db.prepare('SELECT theme FROM appearance_settings WHERE id=1').get().theme, 'pipboy')
 assert.deepEqual(db.prepare('PRAGMA table_info(photo_item_actions)').all().map(row => row.name).slice(-2), ['item_id', 'item_revision'])
 assert.deepEqual(db.prepare('PRAGMA table_info(item_photos)').all().map(row => row.name).slice(-3), ['source_search_id', 'source_photo_id', 'content_sha256'])
 db.close()
 const disabled = await fetch('http://127.0.0.1:3000/api/assistant/conversations', { headers })
 assert.equal(disabled.status, 503)
 assert.equal((await disabled.json()).error, 'assistant_disabled')
 const backup = JSON.parse(execFileSync(process.execPath, ['scripts/backup-database.ts', path, join(dataDir, 'backups')], { encoding: 'utf8' }))
 assert.equal(backup.integrity, 'ok')
 assert.equal(backup.userVersion, 10)
 assert.equal(backup.items, 1)
 assert.equal(backup.places, 1)
 console.log(JSON.stringify({ status: 'ok', migration: 'v1_to_v10_preserves_inventory_ai_controls_photo_actions_and_appearance', auth: '401_without_token', legacyApi: '200', appearance: 'shared_theme_persisted', assistantDisabled: '503', backup: 'verified_in_separate_process' }))
} finally {
 child.kill('SIGTERM')
 if (child.exitCode === null) await new Promise(resolve => child.once('exit', resolve))
 rmSync(dataDir, { recursive: true, force: true })
}
