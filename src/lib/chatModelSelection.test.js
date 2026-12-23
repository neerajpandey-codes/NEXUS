import assert from 'node:assert/strict'
import { test } from 'node:test'
import { resolveSelectedChatModel } from './chatModelSelection.js'

const gemini = { selectionId: 'google_gemini:gemini-default', displayName: 'Gemini', configured: true }
const openai = { selectionId: 'openai_compatible:openai-model', displayName: 'OpenAI-compatible', configured: true }
const openrouter = { selectionId: 'openrouter:vendor/model:free', displayName: 'OpenRouter free model', configured: true }

test('unselected model preference uses only the configured Gemini server default', () => {
  const registry = { models: [gemini, openai], defaultModelId: gemini.selectionId }
  assert.equal(resolveSelectedChatModel(registry, null).selectionId, gemini.selectionId)
})

test('a configured user preference is selected without provider fallback', () => {
  const registry = { models: [gemini, openai], defaultModelId: gemini.selectionId }
  assert.equal(resolveSelectedChatModel(registry, openai.selectionId).selectionId, openai.selectionId)
})

test('Gemini default initializes chat while a configured OpenRouter model remains selectable', () => {
  const registry = {
    models: [gemini, { ...openrouter, configured: true }, { selectionId: 'groq:openai/gpt-oss-20b', configured: false }],
    defaultModelId: gemini.selectionId,
  }
  const initial = resolveSelectedChatModel(registry, null)
  const switched = resolveSelectedChatModel(registry, openrouter.selectionId)

  // ChatPage enables its composer when loading is complete and selectionId is present.
  assert.ok(initial.selectionId)
  assert.equal(initial.selectionId, gemini.selectionId)
  assert.ok(switched.selectionId)
  assert.equal(switched.selectionId, openrouter.selectionId)
})

test('a stale or unconfigured preference fails closed instead of silently switching models', () => {
  const registry = { models: [gemini, { ...openai, configured: false }], defaultModelId: gemini.selectionId }
  assert.deepEqual(resolveSelectedChatModel(registry, openai.selectionId), {
    model: null, selectionId: null, unavailable: true,
  })
})

test('missing Gemini default does not silently choose a configured alternative', () => {
  const registry = { models: [openai], defaultModelId: 'google_gemini:gemini-default' }
  assert.deepEqual(resolveSelectedChatModel(registry, null), { model: null, selectionId: null, unavailable: false })
})
