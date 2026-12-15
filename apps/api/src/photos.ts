import { randomUUID } from 'node:crypto'
import { lstat, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { basename, extname, join } from 'node:path'

export type ImageType = 'image/jpeg' | 'image/png' | 'image/webp'

const EXTENSIONS: Record<ImageType, string> = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
}

const MEDIA_TYPES: Record<string, ImageType> = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
}

export interface PhotoStorage {
  save(bytes: Uint8Array, type: ImageType): Promise<string>
  read(fileName: string): Promise<{ data: Uint8Array; mediaType: ImageType }>
  remove(fileName: string): Promise<void>
  getUsedBytes(): Promise<number>
}

export function detectImageType(bytes: Uint8Array): ImageType | null {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg'
  }

  if (bytes.length >= 8
    && bytes[0] === 0x89
    && bytes[1] === 0x50
    && bytes[2] === 0x4e
    && bytes[3] === 0x47
    && bytes[4] === 0x0d
    && bytes[5] === 0x0a
    && bytes[6] === 0x1a
    && bytes[7] === 0x0a) {
    return 'image/png'
  }

  if (bytes.length >= 12
    && String.fromCharCode(...bytes.slice(0, 4)) === 'RIFF'
    && String.fromCharCode(...bytes.slice(8, 12)) === 'WEBP') {
    return 'image/webp'
  }

  return null
}

function safePath(dir: string, fileName: string): string {
  if (basename(fileName) !== fileName || fileName === '.' || fileName === '..') {
    throw new Error('Недопустимое имя файла фото.')
  }
  return join(dir, fileName)
}

export function createPhotoStorage(dir: string): PhotoStorage {
  return {
    async save(bytes, type) {
      await mkdir(dir, { recursive: true })
      const fileName = `${randomUUID()}${EXTENSIONS[type]}`
      await writeFile(safePath(dir, fileName), bytes, { flag: 'wx', mode: 0o600 })
      return fileName
    },

    async read(fileName) {
      const mediaType = MEDIA_TYPES[extname(fileName).toLowerCase()]
      if (!mediaType) throw new Error('Недопустимое имя файла фото.')
      return { data: await readFile(safePath(dir, fileName)), mediaType }
    },

    async remove(fileName) {
      await rm(safePath(dir, fileName), { force: true })
    },

    async getUsedBytes() {
      let entries
      try {
        entries = await readdir(dir, { withFileTypes: true })
      } catch (error) {
        if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return 0
        throw error
      }

      const sizes = await Promise.all(entries.filter((entry) => entry.isFile()).map(async (entry) => {
        const stats = await lstat(safePath(dir, entry.name))
        return stats.size
      }))
      return sizes.reduce((total, size) => total + size, 0)
    },
  }
}
