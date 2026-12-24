import assert from 'node:assert/strict'
import { test } from 'node:test'
import { getSettingsStorageKey, readSettingsPreferences, writeSettingsPreferences } from './settingsStorage.js'

const USER_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const USER_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'

function memoryStorage(initial = []) {
  const values = new Map(initial)
  return {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, String(value)),
    values,
  }
}

test('settings persistence is isolated by authenticated UUID and switches without fallback leakage', () => {
  const storage = memoryStorage()
  assert.notEqual(getSettingsStorageKey(USER_A), getSettingsStorageKey(USER_B))
  writeSettingsPreferences(USER_A, { appearance: 'aurora', general: { compact: true } }, storage)
  writeSettingsPreferences(USER_B, { appearance: 'dusk', general: { compact: false } }, storage)

  assert.equal(readSettingsPreferences(USER_A, storage).appearance, 'aurora')
  assert.equal(readSettingsPreferences(USER_A, storage).general.compact, true)
  assert.equal(readSettingsPreferences(USER_B, storage).appearance, 'dusk')
  assert.equal(readSettingsPreferences(USER_B, storage).general.compact, false)
})

test('selected chat models persist by user and do not leak when switching accounts', () => {
  const storage = memoryStorage()
  writeSettingsPreferences(USER_A, { general: { chatModelId: 'openai_compatible:model-a' } }, storage)
  writeSettingsPreferences(USER_B, { general: { chatModelId: 'google_gemini:model-b' } }, storage)
  assert.equal(readSettingsPreferences(USER_A, storage).general.chatModelId, 'openai_compatible:model-a')
  assert.equal(readSettingsPreferences(USER_B, storage).general.chatModelId, 'google_gemini:model-b')
  assert.equal(readSettingsPreferences(null, storage).general.chatModelId, null)
})

test('guest UUID preferences persist separately from signed-out local settings', () => {
  const storage = memoryStorage()
  const guestKey = getSettingsStorageKey(USER_A)
  const localKey = getSettingsStorageKey(null)
  assert.notEqual(guestKey, localKey)
  writeSettingsPreferences(USER_A, { general: { language: 'Hindi', enterToSend: false } }, storage)
  writeSettingsPreferences(null, { appearance: 'dusk' }, storage)
  assert.equal(readSettingsPreferences(USER_A, storage).general.language, 'Hindi')
  assert.equal(readSettingsPreferences(null, storage).appearance, 'dusk')
  assert.equal(readSettingsPreferences(null, storage).general.language, 'English (US)')
})

test('invalid authenticated identities fail closed instead of using the signed-out namespace', () => {
  const storage = memoryStorage([[getSettingsStorageKey(null), JSON.stringify({ appearance: 'dusk' })]])
  assert.equal(getSettingsStorageKey('not-a-uuid'), null)
  assert.equal(readSettingsPreferences('not-a-uuid', storage).appearance, 'midnight')
  assert.equal(writeSettingsPreferences('not-a-uuid', { appearance: 'aurora' }, storage), false)
  assert.equal(readSettingsPreferences(null, storage).appearance, 'dusk')
})

test('legacy unscoped preferences are not assigned to accounts and no fabricated profile is restored', () => {
  const storage = memoryStorage([['nexus-ui-preferences', JSON.stringify({ appearance: 'dusk', profile: { name: 'Old fake' } })]])
  assert.equal(readSettingsPreferences(USER_A, storage).appearance, 'midnight')
  assert.equal('profile' in readSettingsPreferences(USER_A, storage), false)
  assert.equal(storage.values.has('nexus-ui-preferences'), true)
})

test('corrupted preferences and storage failures fall back safely', () => {
  const corrupted = memoryStorage([[getSettingsStorageKey(USER_A), '{broken']])
  assert.equal(readSettingsPreferences(USER_A, corrupted).appearance, 'midnight')
  const failing = { getItem() { throw new Error('private storage failure') }, setItem() { throw new Error('private storage failure') } }
  assert.equal(readSettingsPreferences(USER_A, failing).appearance, 'midnight')
  assert.equal(writeSettingsPreferences(USER_A, {}, failing), false)
})

test('reminder preferences persist per account and invalid lead times normalize', () => {
  const storage = memoryStorage()
  writeSettingsPreferences(USER_A, { reminders: { enabled: false, leadMinutes: 15 } }, storage)
  writeSettingsPreferences(USER_B, { reminders: { enabled: true, leadMinutes: 999 } }, storage)
  assert.deepEqual(readSettingsPreferences(USER_A, storage).reminders, { enabled: false, leadMinutes: 15 })
  assert.deepEqual(readSettingsPreferences(USER_B, storage).reminders, { enabled: true, leadMinutes: 60 })
  assert.deepEqual(readSettingsPreferences(null, storage).reminders, { enabled: true, leadMinutes: 60 })
})

test('personalization preferences persist per account and invalid values fall back', () => {
  const storage = memoryStorage()
  writeSettingsPreferences(USER_A, {
    personalization: { responseStyle: 'concise', language: 'hinglish', focusStartHour: 6, focusEndHour: 9 },
  }, storage)
  const saved = readSettingsPreferences(USER_A, storage).personalization
  assert.deepEqual(saved, { responseStyle: 'concise', language: 'hinglish', focusStartHour: 6, focusEndHour: 9 })
  assert.equal(readSettingsPreferences(USER_B, storage).personalization.language, 'english')
  writeSettingsPreferences(USER_B, {
    personalization: { responseStyle: 'loud', language: 'klingon', focusStartHour: 99, focusEndHour: 3 },
  }, storage)
  const fallback = readSettingsPreferences(USER_B, storage).personalization
  assert.equal(fallback.responseStyle, 'balanced')
  assert.equal(fallback.language, 'english')
  assert.ok(fallback.focusEndHour > fallback.focusStartHour)
})
