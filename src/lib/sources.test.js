import assert from 'node:assert/strict'
import { test } from 'node:test'
import { normalizeSources } from './sources.js'

test('normalizeSources keeps unique safe HTTP links only', () => {
  assert.deepEqual(normalizeSources([
    { title: ' One ', url: 'https://example.com/a' },
    { title: 'duplicate', url: 'https://example.com/a' },
    { title: 'unsafe scheme', url: 'javascript:alert(1)' },
    { title: 'credentials', url: 'https://user:pass@example.com' },
    { title: '', url: 'https://example.com/empty' },
  ]), [{ title: 'One', url: 'https://example.com/a' }])
})
