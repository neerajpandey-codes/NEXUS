import assert from 'node:assert/strict'
import test from 'node:test'
import {
  MAX_IMAGE_NEGATIVE_PROMPT_CHARACTERS,
  MAX_IMAGE_PROMPT_CHARACTERS,
  applyEnhancedPromptToImageStudioState,
  isPngDataUrl,
  validateImagePrompt,
  validateNegativeImagePrompt,
} from './imageGeneration.js'

test('image prompt validation requires non-empty text and trims surrounding whitespace', () => {
  assert.equal(validateImagePrompt('   ').valid, false)
  assert.deepEqual(validateImagePrompt('  A quiet forest  '), {
    valid: true,
    value: 'A quiet forest',
    error: '',
  })
})

test('image prompt validation enforces the backend prompt limit', () => {
  assert.equal(validateImagePrompt('a'.repeat(MAX_IMAGE_PROMPT_CHARACTERS)).valid, true)
  assert.equal(validateImagePrompt('a'.repeat(MAX_IMAGE_PROMPT_CHARACTERS + 1)).valid, false)
})

test('negative prompt validation allows empty input, trims text, and enforces the backend limit', () => {
  assert.deepEqual(validateNegativeImagePrompt('   '), { valid: true, value: '', error: '' })
  assert.deepEqual(validateNegativeImagePrompt('  blurry, watermark  '), {
    valid: true,
    value: 'blurry, watermark',
    error: '',
  })
  assert.equal(validateNegativeImagePrompt('x'.repeat(MAX_IMAGE_NEGATIVE_PROMPT_CHARACTERS)).valid, true)
  assert.equal(validateNegativeImagePrompt('x'.repeat(MAX_IMAGE_NEGATIVE_PROMPT_CHARACTERS + 1)).valid, false)
  assert.equal(validateNegativeImagePrompt(42).valid, false)
})

test('applying an enhanced prompt preserves the separate negative prompt', () => {
  const state = {
    prompt: 'A forest',
    originalPrompt: null,
    negativePrompt: 'text, watermark',
  }

  assert.deepEqual(applyEnhancedPromptToImageStudioState(state, 'A detailed forest at dawn'), {
    prompt: 'A detailed forest at dawn',
    originalPrompt: 'A forest',
    negativePrompt: 'text, watermark',
  })
})

test('only PNG base64 data URLs are accepted for generated images', () => {
  assert.equal(isPngDataUrl('data:image/png;base64,iVBORw0KGgo='), true)
  assert.equal(isPngDataUrl('data:image/jpeg;base64,/9j/4AAQ'), false)
  assert.equal(isPngDataUrl('data:image/png;base64,not valid!'), false)
})
