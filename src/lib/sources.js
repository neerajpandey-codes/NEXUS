export function normalizeSources(value) {
  if (!Array.isArray(value)) return []
  const seen = new Set()
  const sources = []
  const sourceTypes = new Set([
    'research_publication', 'official_documentation', 'government_science',
    'research_institution', 'company_research', 'technical_documentation', 'technical_publication', 'general_context',
  ])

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
      const normalized = { title, url: rawUrl }
      if (sourceTypes.has(source.source_type)) normalized.sourceType = source.source_type
      if (typeof source.published_date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(source.published_date)) {
        const parsedDate = new Date(`${source.published_date}T00:00:00Z`)
        if (!Number.isNaN(parsedDate.getTime()) && parsedDate.toISOString().slice(0, 10) === source.published_date) {
          normalized.publishedDate = source.published_date
        }
      }
      sources.push(normalized)
    } catch {
      continue
    }
    if (sources.length === 10) break
  }

  return sources
}
