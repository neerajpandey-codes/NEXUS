import { settingsDefaults } from '../data/phase7Data.js'
import { normalizeReminderLeadMinutes } from './taskReminders.js'

export const SETTINGS_STORAGE_PREFIX = 'nexus-ui-preferences'
const USER_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const appearances = new Set(['midnight', 'aurora', 'dusk'])
const languages = new Set(['English (US)', 'English (UK)', 'Hindi', '日本語'])
const responseStyles = new Set(['concise', 'balanced', 'detailed'])
const chatLanguages = new Set(['english', 'hinglish'])

function normalizeFocusHour(value, fallback, min, max) {
  return Number.isInteger(value) && value >= min && value <= max ? value : fallback
}

export function getSettingsStorageKey(userId) {
  if (typeof userId === 'string' && USER_ID_PATTERN.test(userId)) {
    return `${SETTINGS_STORAGE_PREFIX}:user:${userId.toLowerCase()}`
  }
  if (userId !== null && userId !== undefined) return null
  // The anonymous local workspace is deliberately separate from every account.
  return `${SETTINGS_STORAGE_PREFIX}:local`
}

export function normalizeSettingsPreferences(saved) {
  if (!saved || typeof saved !== 'object' || Array.isArray(saved)) return structuredClone(settingsDefaults)
  return {
    appearance: appearances.has(saved.appearance) ? saved.appearance : settingsDefaults.appearance,
    notifications: {
      product: typeof saved.notifications?.product === 'boolean' ? saved.notifications.product : settingsDefaults.notifications.product,
      activity: typeof saved.notifications?.activity === 'boolean' ? saved.notifications.activity : settingsDefaults.notifications.activity,
      tips: typeof saved.notifications?.tips === 'boolean' ? saved.notifications.tips : settingsDefaults.notifications.tips,
    },
    reminders: {
      enabled: typeof saved.reminders?.enabled === 'boolean' ? saved.reminders.enabled : settingsDefaults.reminders.enabled,
      leadMinutes: normalizeReminderLeadMinutes(saved.reminders?.leadMinutes),
    },
    voice: {
      inputEnabled: typeof saved.voice?.inputEnabled === 'boolean' ? saved.voice.inputEnabled : settingsDefaults.voice.inputEnabled,
      outputEnabled: typeof saved.voice?.outputEnabled === 'boolean' ? saved.voice.outputEnabled : settingsDefaults.voice.outputEnabled,
    },
    general: {
      compact: typeof saved.general?.compact === 'boolean' ? saved.general.compact : settingsDefaults.general.compact,
      enterToSend: typeof saved.general?.enterToSend === 'boolean' ? saved.general.enterToSend : settingsDefaults.general.enterToSend,
      language: languages.has(saved.general?.language) ? saved.general.language : settingsDefaults.general.language,
      chatModelId: typeof saved.general?.chatModelId === 'string' && saved.general.chatModelId.length <= 300
        ? saved.general.chatModelId
        : settingsDefaults.general.chatModelId,
    },
    personalization: (() => {
      const start = normalizeFocusHour(saved.personalization?.focusStartHour, settingsDefaults.personalization.focusStartHour, 0, 23)
      const end = normalizeFocusHour(saved.personalization?.focusEndHour, settingsDefaults.personalization.focusEndHour, 1, 24)
      return {
        responseStyle: responseStyles.has(saved.personalization?.responseStyle)
          ? saved.personalization.responseStyle : settingsDefaults.personalization.responseStyle,
        language: chatLanguages.has(saved.personalization?.language)
          ? saved.personalization.language : settingsDefaults.personalization.language,
        focusStartHour: start,
        focusEndHour: end > start ? end : settingsDefaults.personalization.focusEndHour,
      }
    })(),
  }
}

function browserStorage() {
  try { return globalThis.localStorage ?? null } catch { return null }
}

export function readSettingsPreferences(userId, storage = browserStorage()) {
  const key = getSettingsStorageKey(userId)
  if (!storage || !key) return structuredClone(settingsDefaults)
  try {
    const raw = storage.getItem(key)
    return raw === null ? structuredClone(settingsDefaults) : normalizeSettingsPreferences(JSON.parse(raw))
  } catch {
    return structuredClone(settingsDefaults)
  }
}

export function writeSettingsPreferences(userId, preferences, storage = browserStorage()) {
  const key = getSettingsStorageKey(userId)
  if (!storage || !key) return false
  try {
    storage.setItem(key, JSON.stringify(normalizeSettingsPreferences(preferences)))
    return true
  } catch {
    return false
  }
}
