import assert from 'node:assert/strict'
import { test } from 'node:test'
import { resolveSupabaseConfig } from './supabase.js'

test('Supabase configuration reports missing variable names without values', () => {
  const config = resolveSupabaseConfig({})

  assert.equal(config.url, null)
  assert.equal(config.publishableKey, null)
  assert.match(config.error, /VITE_SUPABASE_URL/)
  assert.match(config.error, /VITE_SUPABASE_PUBLISHABLE_KEY/)
})

test('Supabase configuration accepts HTTPS project URLs and trims values', () => {
  const config = resolveSupabaseConfig({
    VITE_SUPABASE_URL: ' https://example-project.supabase.co/ ',
    VITE_SUPABASE_PUBLISHABLE_KEY: ' test-publishable-key ',
  })

  assert.equal(config.url, 'https://example-project.supabase.co')
  assert.equal(config.publishableKey, 'test-publishable-key')
  assert.equal(config.error, null)
})

test('Supabase configuration permits local HTTP and rejects remote HTTP or malformed URLs', () => {
  const local = resolveSupabaseConfig({
    VITE_SUPABASE_URL: 'http://localhost:54321',
    VITE_SUPABASE_PUBLISHABLE_KEY: 'test-key',
  })
  const remoteHttp = resolveSupabaseConfig({
    VITE_SUPABASE_URL: 'http://example.com',
    VITE_SUPABASE_PUBLISHABLE_KEY: 'test-key',
  })
  const malformed = resolveSupabaseConfig({
    VITE_SUPABASE_URL: 'not-a-url',
    VITE_SUPABASE_PUBLISHABLE_KEY: 'test-key',
  })

  assert.equal(local.error, null)
  assert.match(remoteHttp.error, /HTTPS/)
  assert.match(malformed.error, /absolute HTTP or HTTPS URL/)
  assert.equal(remoteHttp.error.includes('example.com'), false)
})
