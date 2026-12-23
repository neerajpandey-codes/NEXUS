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

test('normalizeSources preserves only validated research category and publication date metadata', () => {
  assert.deepEqual(normalizeSources([
    {
      title: 'Research paper', url: 'https://arxiv.org/abs/1234.5678',
      source_type: 'research_publication', published_date: '2024-02-29',
    },
    {
      title: 'Invalid metadata', url: 'https://example.com/source',
      source_type: 'peer_reviewed_verified', published_date: '2024-02-30',
    },
  ]), [
    { title: 'Research paper', url: 'https://arxiv.org/abs/1234.5678', sourceType: 'research_publication', publishedDate: '2024-02-29' },
    { title: 'Invalid metadata', url: 'https://example.com/source' },
  ])
})
