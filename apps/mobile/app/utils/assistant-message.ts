import { marked, Renderer } from 'marked'
import type { AssistantReply } from '@gde/contracts'

const renderer = new Renderer()
renderer.html = ({ text }) => escapeHtml(text)
renderer.image = ({ text }) => escapeHtml(text)

function escapeHtml(value: string) {
  return value.replace(/[&<>"']/g, (character) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]!)
}

function isSource(value: unknown): value is AssistantReply['sources'][number] {
  if (!value || typeof value !== 'object') return false
  const source = value as Record<string, unknown>
  return typeof source.toolCallId === 'string'
    && (source.entity === 'item' || source.entity === 'place')
    && Number.isInteger(source.entityId) && Number.isInteger(source.placeId)
    && (source.match === 'direct' || source.match === 'possible')
}

export function assistantDisplay(reply: AssistantReply) {
  let text = reply.text
  let sources = reply.sources
  const candidate = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '')

  if (candidate.startsWith('{')) {
    try {
      const parsed: unknown = JSON.parse(candidate)
      if (parsed && typeof parsed === 'object') {
        const envelope = parsed as Record<string, unknown>
        if (typeof envelope.text === 'string' && ['answer', 'clarification', 'unsupported'].includes(String(envelope.kind))) {
          text = envelope.text
          if (Array.isArray(envelope.sources)) sources = [...sources, ...envelope.sources.filter(isSource)]
        }
      }
    } catch { /* Keep malformed JSON visible as ordinary message text. */ }
  }

  const uniqueSources = sources.filter((source, index, all) => all.findIndex((other) =>
    other.entity === source.entity && other.entityId === source.entityId && other.placeId === source.placeId,
  ) === index)

  return { text, sources: uniqueSources }
}

export function renderAssistantMarkdown(text: string) {
  return marked.parse(text, { renderer, breaks: true }) as string
}
