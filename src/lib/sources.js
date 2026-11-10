export function normalizeSources(value) {
  if (!Array.isArray(value)) return []
  const seen = new Set()
  const sources = []

  for (const source of value) {
    if (!source || typeof source !== 'object') continue
    const title = typeof source.title === 'string' ? source.title.trim().slice(0, 300) : ''
    const rawUrl = typeof source.url === 'string' ? source.url.trim().slice(0, 2048) : ''
    if (!title || !rawUrl) continue
    try {
      const parsed = new URL(rawUrl)
      if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) continue
      if (seen.has(rawUrl)) continue
      seen.add(rawUrl)
      sources.push({ title, url: rawUrl })
    } catch {
      continue
    }
    if (sources.length === 10) break
  }

  return sources
}
