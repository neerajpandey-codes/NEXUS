import assert from 'node:assert/strict'
import { test } from 'node:test'
import { generatePresentation } from './api.js'
import {
  decodePresentationBase64,
  downloadPresentationFile,
  validatePresentationInput,
} from './presentationGenerator.js'

test('presentation input requires one valid topic or bounded PDF text and a supported slide count', () => {
  assert.equal(validatePresentationInput({ topic: 'A useful topic', slideCount: 3 }).valid, true)
  assert.equal(validatePresentationInput({ sourceText: 'Extracted PDF content', slideCount: 20 }).valid, true)
  for (const input of [
    { topic: '', slideCount: 3 },
    { topic: 'Both sources', sourceText: 'PDF text', slideCount: 3 },
    { topic: 'A topic', slideCount: 2 },
    { topic: 'x'.repeat(2_001), slideCount: 3 },
    { sourceText: 'x'.repeat(60_001), slideCount: 3 },
  ]) assert.equal(validatePresentationInput(input).valid, false)
})

test('generation sends authenticated endpoint request shape and validates the returned outline', async () => {
  let details
  const result = await generatePresentation({ topic: 'A useful topic', slideCount: 3 }, {
    modelId: 'google_gemini:configured-model',
    request: async (url, options) => {
      details = { url, options }
      return new Response(JSON.stringify({
        title: 'Topic', subtitle: '',
        slides: [1, 2, 3].map((number) => ({ title: `Slide ${number}`, bullets: [`Point ${number}`], speaker_notes: '' })),
        pptx_base64: 'UEsDBA==', guest_messages_remaining: 9,
      }))
    },
  })
  assert.match(details.url, /\/api\/presentations\/generate$/)
  assert.equal(details.options.method, 'POST')
  assert.deepEqual(JSON.parse(details.options.body), {
    topic: 'A useful topic', slide_count: 3, model_id: 'google_gemini:configured-model',
  })
  assert.equal(result.slides.length, 3)
  assert.equal(result.pptx.type, 'application/vnd.openxmlformats-officedocument.presentationml.presentation')
  assert.equal(result.guestMessagesRemaining, 9)
})

test('malformed PPTX data and incomplete outlines fail safely', async () => {
  assert.throws(() => decodePresentationBase64('bm90LWEtemlw'), /presentation file.*invalid/i)
  await assert.rejects(generatePresentation({ topic: 'A useful topic', slideCount: 3 }, {
    request: async () => new Response(JSON.stringify({
      title: 'Topic', slides: [], pptx_base64: 'UEsDBA==',
    })),
  }), /invalid slide outline/i)
})

test('download uses a sanitized filename and revokes its temporary object URL', () => {
  const calls = []
  const blob = new Blob(['pptx'], { type: 'application/vnd.openxmlformats-officedocument.presentationml.presentation' })
  downloadPresentationFile(blob, 'Climate & Energy / 2026', {
    createObjectURL: () => 'blob:temporary',
    revokeObjectURL: (url) => calls.push(['revoke', url]),
    createAnchor: () => ({ click() { calls.push(['click', this.download, this.href]) } }),
    schedule: (callback, delay) => { calls.push(['schedule', delay]); callback() },
  })
  assert.deepEqual(calls, [
    ['click', 'Climate-Energy-2026.pptx', 'blob:temporary'],
    ['schedule', 0],
    ['revoke', 'blob:temporary'],
  ])
})
