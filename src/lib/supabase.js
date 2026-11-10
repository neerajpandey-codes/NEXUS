import { createClient } from '@supabase/supabase-js'

/** Validate the public Vite settings without including their values in errors. */
export function resolveSupabaseConfig(environment = {}) {
  const urlValue = typeof environment.VITE_SUPABASE_URL === 'string'
    ? environment.VITE_SUPABASE_URL.trim()
    : ''
  const publishableKey = typeof environment.VITE_SUPABASE_PUBLISHABLE_KEY === 'string'
    ? environment.VITE_SUPABASE_PUBLISHABLE_KEY.trim()
    : ''
  const missing = []

  if (!urlValue) missing.push('VITE_SUPABASE_URL')
  if (!publishableKey) missing.push('VITE_SUPABASE_PUBLISHABLE_KEY')
  if (missing.length) {
    return {
      url: null,
      publishableKey: null,
      error: `Supabase is not configured. Set ${missing.join(' and ')} in .env.local, then restart Vite.`,
    }
  }

  let parsedUrl
  try {
    parsedUrl = new URL(urlValue)
  } catch {
    return {
      url: null,
      publishableKey: null,
      error: 'Supabase configuration is invalid: VITE_SUPABASE_URL must be an absolute HTTP or HTTPS URL.',
    }
  }

  const isLocalhost = ['localhost', '127.0.0.1', '[::1]'].includes(parsedUrl.hostname)
  if (
    !['http:', 'https:'].includes(parsedUrl.protocol)
    || !parsedUrl.hostname
    || parsedUrl.username
    || parsedUrl.password
    || parsedUrl.search
    || parsedUrl.hash
    || (parsedUrl.protocol !== 'https:' && !isLocalhost)
  ) {
    return {
      url: null,
      publishableKey: null,
      error: 'Supabase configuration is invalid: use an HTTPS project URL (HTTP is allowed for localhost only).',
    }
  }

  return { url: urlValue.replace(/\/+$/, ''), publishableKey, error: null }
}

const supabaseConfig = resolveSupabaseConfig(import.meta.env ?? {})

// Capture the callback URL before Supabase's PKCE initialization can clean it
// from the address bar. Only the in-memory app needs this; never log it.
export const initialSupabaseCallbackUrl = typeof window === 'undefined'
  ? ''
  : window.location.href

export const supabaseConfigurationError = supabaseConfig.error
export const supabase = supabaseConfig.error
  ? null
  : createClient(supabaseConfig.url, supabaseConfig.publishableKey, {
      auth: {
        flowType: 'pkce',
        autoRefreshToken: true,
        persistSession: true,
        detectSessionInUrl: true,
      },
    })

if (import.meta.env?.DEV && supabaseConfigurationError) {
  console.error(`[NEXUS] ${supabaseConfigurationError}`)
}
