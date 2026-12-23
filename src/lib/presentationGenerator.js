export const MIN_PRESENTATION_SLIDES = 3
export const MAX_PRESENTATION_SLIDES = 20
export const MAX_PRESENTATION_TOPIC_CHARACTERS = 2_000
export const MAX_PRESENTATION_SOURCE_CHARACTERS = 60_000

export function validatePresentationInput({ topic = '', sourceText = '', slideCount } = {}) {
  if (!Number.isInteger(slideCount) || slideCount < MIN_PRESENTATION_SLIDES || slideCount > MAX_PRESENTATION_SLIDES) {
    return { valid: false, error: `Choose between ${MIN_PRESENTATION_SLIDES} and ${MAX_PRESENTATION_SLIDES} slides.` }
  }
  if (typeof topic !== 'string' || typeof sourceText !== 'string') return { valid: false, error: 'Provide a topic or a PDF.' }
  const cleanTopic = topic.trim()
  const cleanSource = sourceText.trim()
  if (Boolean(cleanTopic) === Boolean(cleanSource)) return { valid: false, error: 'Provide either a topic or extracted PDF text.' }
  if (cleanTopic.length > MAX_PRESENTATION_TOPIC_CHARACTERS) return { valid: false, error: 'The topic is limited to 2,000 characters.' }
  if (cleanSource.length > MAX_PRESENTATION_SOURCE_CHARACTERS) return { valid: false, error: 'This PDF contains too much text for one presentation. Use a shorter document.' }
  return { valid: true, value: { topic: cleanTopic || null, sourceText: cleanSource || null, slideCount } }
}

export function decodePresentationBase64(value) {
  if (typeof value !== 'string' || !value || value.length > 1_000_000 || value.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) {
    throw new Error('The presentation file returned by NEXUS is invalid.')
  }
  let binary
  try { binary = globalThis.atob(value) } catch { throw new Error('The presentation file returned by NEXUS is invalid.') }
  if (binary.length < 4 || binary.charCodeAt(0) !== 0x50 || binary.charCodeAt(1) !== 0x4b) {
    throw new Error('The presentation file returned by NEXUS is invalid.')
  }
  const bytes = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index)
  return new Blob([bytes], { type: 'application/vnd.openxmlformats-officedocument.presentationml.presentation' })
}

export function downloadPresentationFile(blob, title, {
  createObjectURL = (value) => URL.createObjectURL(value),
  revokeObjectURL = (url) => URL.revokeObjectURL(url),
  createAnchor = () => document.createElement('a'),
  schedule = globalThis.setTimeout,
} = {}) {
  if (!(blob instanceof Blob) || blob.type !== 'application/vnd.openxmlformats-officedocument.presentationml.presentation') {
    throw new Error('The presentation file is unavailable.')
  }
  const safeName = (typeof title === 'string' ? title : 'nexus-presentation')
    .normalize('NFKD').replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'nexus-presentation'
  const url = createObjectURL(blob)
  const anchor = createAnchor()
  anchor.href = url
  anchor.download = `${safeName}.pptx`
  anchor.click()
  schedule(() => revokeObjectURL(url), 0)
}
