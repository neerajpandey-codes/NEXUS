const STOP_WORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'by', 'for', 'from', 'in', 'is', 'it',
  'of', 'on', 'or', 'that', 'the', 'this', 'to', 'was', 'were', 'what', 'when',
  'where', 'which', 'who', 'why', 'with', 'how', 'about', 'please', 'document', 'pdf',
])

export function tokenizeDocumentQuery(value) {
  if (typeof value !== 'string') return []
  return value.toLocaleLowerCase().match(/[\p{L}\p{N}]{2,}/gu)?.filter((word) => !STOP_WORDS.has(word)) ?? []
}

function scoreChunks(chunks, query) {
  const terms = [...new Set(tokenizeDocumentQuery(query))]
  if (!terms.length) return chunks.map((chunk, index) => ({ chunk, index, score: 0 }))
  const tokenized = chunks.map((chunk) => tokenizeDocumentQuery(chunk.text))
  const averageLength = tokenized.reduce((sum, tokens) => sum + tokens.length, 0) / Math.max(1, tokenized.length)
  const documentFrequency = new Map(terms.map((term) => [
    term,
    tokenized.reduce((count, tokens) => count + Number(tokens.includes(term)), 0),
  ]))
  return chunks.map((chunk, index) => {
    const tokens = tokenized[index]
    const frequencies = new Map()
    tokens.forEach((token) => frequencies.set(token, (frequencies.get(token) ?? 0) + 1))
    const score = terms.reduce((total, term) => {
      const frequency = frequencies.get(term) ?? 0
      if (!frequency) return total
      const df = documentFrequency.get(term) ?? 0
      const idf = Math.log(1 + (chunks.length - df + 0.5) / (df + 0.5))
      const normalization = frequency + 1.2 * (0.25 + 0.75 * tokens.length / Math.max(1, averageLength))
      return total + idf * (frequency * 2.2) / normalization
    }, 0)
    return { chunk, index, score }
  })
}

function isSummaryQuery(query) {
  return /\b(summar(?:y|ize|ise)|overview|key points|main points|highlights|abstract)\b/i.test(query)
}

function selectForSummary(chunks, maxCharacters) {
  const ordered = [...chunks].sort((a, b) => (a.pageNumber ?? Number.MAX_SAFE_INTEGER) - (b.pageNumber ?? Number.MAX_SAFE_INTEGER))
  if (ordered.reduce((sum, chunk) => sum + chunk.text.length, 0) <= maxCharacters) return ordered
  // Spread a summary sample through the document instead of taking only its opening pages.
  const selected = []
  const stride = Math.max(1, Math.ceil(ordered.length / 8))
  for (let start = 0; start < stride; start += 1) {
    for (let index = start; index < ordered.length; index += stride) {
      const candidate = ordered[index]
      if (selected.reduce((sum, chunk) => sum + chunk.text.length, 0) + candidate.text.length <= maxCharacters) {
        selected.push(candidate)
        if (selected.length >= 8) return selected.sort((a, b) => (a.pageNumber ?? 0) - (b.pageNumber ?? 0))
      }
    }
  }
  return selected.sort((a, b) => (a.pageNumber ?? 0) - (b.pageNumber ?? 0))
}

export function retrieveDocumentChunks(documents, query, {
  maxTotalCharacters = 30_000,
  maxPerDocumentCharacters = 10_000,
  maxChunksPerDocument = 8,
} = {}) {
  if (!Array.isArray(documents) || !documents.length) return []
  const summary = isSummaryQuery(query)
  const selected = []
  let remainingTotal = maxTotalCharacters

  documents.forEach((document) => {
    const chunks = Array.isArray(document.chunks) && document.chunks.length
      ? document.chunks
      : typeof document.extractedText === 'string' && document.extractedText.trim()
        ? [{ chunkId: `legacy-${document.documentId}`, pageNumber: null, extractionMethod: 'legacy_text', text: document.extractedText }]
        : []
    if (!chunks.length || remainingTotal <= 0) return
    const perDocumentLimit = Math.min(maxPerDocumentCharacters, remainingTotal)
    let chosen
    const pageRequest = typeof query === 'string'
      ? query.match(/\bpages?\s+(\d{1,3})(?:\s*(?:-|to|through)\s*(\d{1,3}))?\b/i)
      : null
    const requestedPageStart = pageRequest ? Number(pageRequest[1]) : null
    const requestedPageEnd = pageRequest ? Number(pageRequest[2] ?? pageRequest[1]) : null
    if (pageRequest) {
      chosen = chunks.filter((chunk) => Number.isInteger(chunk.pageNumber)
        && chunk.pageNumber >= requestedPageStart && chunk.pageNumber <= requestedPageEnd)
      if (!chosen.length) {
        const pageLabel = requestedPageStart === requestedPageEnd
          ? `page ${requestedPageStart}`
          : `pages ${requestedPageStart}-${requestedPageEnd}`
        selected.push({
          document_id: document.documentId,
          filename: document.filename,
          extracted_text: `[Retrieval note: no extracted passage is available for the requested ${pageLabel}. Do not infer page contents.]`,
        })
        return
      }
    } else if (summary) {
      chosen = selectForSummary(chunks, perDocumentLimit)
    } else {
      const ranked = scoreChunks(chunks, query)
        .sort((a, b) => b.score - a.score || a.index - b.index)
      // If there are no lexical matches, provide a small excerpt while the model is
      // instructed to say the documents do not contain enough supporting evidence.
      const relevant = ranked.filter((entry) => entry.score > 0)
      chosen = (relevant.length ? relevant : ranked.slice(0, 1))
        .slice(0, maxChunksPerDocument)
        .map(({ chunk }) => chunk)
    }
    let used = 0
    const accepted = []
    for (const chunk of chosen) {
      if (accepted.length >= maxChunksPerDocument || used + chunk.text.length > perDocumentLimit) continue
      accepted.push(chunk)
      used += chunk.text.length
    }
    if (!accepted.length) return
    const extractedText = accepted.map((chunk) => {
      const page = Number.isInteger(chunk.pageNumber) ? `page ${chunk.pageNumber}` : 'page number unavailable'
      const method = chunk.extractionMethod || 'selectable_text'
      return `[Document: ${document.filename}; ${page}; extraction: ${method}]\n${chunk.text}`
    }).join('\n\n')
    selected.push({ document_id: document.documentId, filename: document.filename, extracted_text: extractedText })
    remainingTotal -= used
  })

  return selected
}
