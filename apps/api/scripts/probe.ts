import { readdir, readFile } from 'node:fs/promises'
import { basename, extname, resolve } from 'node:path'
import type { Item } from '@gde/contracts'
import { createModels } from '../src/llm/models.ts'
import { findPlaces } from '../src/llm/ask.ts'
import { LlmError } from '../src/llm/errors.ts'
import { recognizeItems } from '../src/llm/recognize.ts'

const MIME_TYPES: Record<string, string> = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
}

function parseArgs(args: string[]) {
  const [folder, ...rest] = args
  if (!folder) throw new Error('Укажите папку с фотографиями.')

  const options = new Map<string, string>()
  for (let index = 0; index < rest.length; index += 2) {
    const key = rest[index]
    const value = rest[index + 1]
    if (!key?.startsWith('--') || value === undefined) throw new Error('Проверьте параметры команды.')
    options.set(key, value)
  }

  const models = options.get('--models')?.split(',').map((model) => model.trim()).filter(Boolean) ?? []
  const question = options.get('--ask')
  if (models.length === 0 || !question) throw new Error('Нужны параметры --models и --ask.')

  return { folder: resolve(folder), hint: options.get('--hint') ?? null, models, question }
}

async function loadPhotos(folder: string) {
  const names = (await readdir(folder, { withFileTypes: true }))
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name)
    .sort()

  const photos = await Promise.all(names.map(async (name) => {
    const mediaType = MIME_TYPES[extname(name).toLowerCase()]
    if (!mediaType) throw new Error('В папке есть файл не JPEG, PNG или WebP.')
    return { data: new Uint8Array(await readFile(resolve(folder, name))), mediaType }
  }))
  if (photos.length === 0) throw new Error('В папке нет фотографий.')
  return photos
}

async function main() {
  let args
  try {
    args = parseArgs(process.argv.slice(2))
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'Неверные параметры.')
    process.exitCode = 2
    return
  }

  const baseURL = process.env.LLM_BASE_URL
  const apiKey = process.env.LLM_API_KEY
  if (!baseURL || !apiKey) {
    console.error('Укажите LLM_BASE_URL и LLM_API_KEY в .env.')
    process.exitCode = 2
    return
  }

  let photos
  try {
    photos = await loadPhotos(args.folder)
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'Не удалось прочитать фотографии.')
    process.exitCode = 2
    return
  }

  for (const modelId of args.models) {
    console.log(`\nМодель: ${modelId}`)
    try {
      const models = createModels({ baseURL, apiKey, visionModel: modelId, textModel: modelId })
      const started = Date.now()
      const items = await recognizeItems(models.vision, {
        photos,
        placeName: basename(args.folder),
        hint: args.hint,
        existingNames: [],
      })
      console.log(`Распознавание: ${Date.now() - started} мс`)
      console.log(JSON.stringify(items, null, 2))

      const inventoryItems: Item[] = items.map((item, index) => ({
        id: index + 1,
        placeId: 1,
        name: item.name,
        details: item.details,
      }))
      const matches = await findPlaces(models.text, args.question, [{
        id: 1,
        name: basename(args.folder),
        location: 'тестовая коробка',
        hint: args.hint,
        items: inventoryItems,
      }])
      console.log('Результат поиска:')
      console.log(JSON.stringify(matches, null, 2))
    } catch (error) {
      if (error instanceof LlmError) console.error(error.message)
      else console.error('Проверка модели не удалась. Проверьте настройки и попробуйте ещё раз.')
    }
  }
}

await main()
