import { createContext, createElement, useCallback, useContext, useEffect, useState } from 'react'
import { useAuth } from '../context/AuthContext.js'
import { settingsDefaults } from '../data/phase7Data.js'
import { getSettingsStorageKey, normalizeSettingsPreferences, readSettingsPreferences, writeSettingsPreferences } from '../lib/settingsStorage.js'

const SettingsPreferencesContext = createContext(null)

export function SettingsPreferencesProvider({ children }) {
  const { isLoading: authLoading, isAuthenticated, userId } = useAuth()
  const storageUserId = !authLoading && isAuthenticated ? userId : null
  const storageKey = authLoading
    ? null
    : isAuthenticated
      ? getSettingsStorageKey(storageUserId)
      : getSettingsStorageKey(null)
  const [snapshot, setSnapshot] = useState({ storageKey: null, preferences: structuredClone(settingsDefaults) })

  useEffect(() => {
    if (!storageKey) return
    setSnapshot({ storageKey, preferences: readSettingsPreferences(storageUserId) })
  }, [storageKey, storageUserId])

  useEffect(() => {
    if (!storageKey || snapshot.storageKey !== storageKey) return
    writeSettingsPreferences(storageUserId, snapshot.preferences)
  }, [snapshot, storageKey, storageUserId])

  const setPreferences = useCallback((update) => {
    if (!storageKey) return
    setSnapshot((current) => {
      const currentPreferences = current.storageKey === storageKey
        ? current.preferences
        : readSettingsPreferences(storageUserId)
      const next = typeof update === 'function' ? update(currentPreferences) : update
      return { storageKey, preferences: normalizeSettingsPreferences(next) }
    })
  }, [storageKey, storageUserId])

  const preferences = snapshot.storageKey === storageKey && storageKey
    ? snapshot.preferences
    : settingsDefaults

  return createElement(SettingsPreferencesContext.Provider, { value: [preferences, setPreferences] }, children)
}

export default function useSettingsPreferences() {
  const context = useContext(SettingsPreferencesContext)
  if (!context) throw new Error('useSettingsPreferences must be used inside SettingsPreferencesProvider')
  return context
}
