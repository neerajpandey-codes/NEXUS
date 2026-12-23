import assert from 'node:assert/strict'
import { test } from 'node:test'
import { retrieveDocumentChunks, tokenizeDocumentQuery } from './documentRetrieval.js'

const chunk = (pageNumber, text, extractionMethod = 'selectable_text') => ({
  chunkId: `chunk-${pageNumber}-${text.slice(0, 8)}`,
  pageNumber,
  extractionMethod,
  text,
})

test('retrieval ranks query-relevant passages and preserves source page references', () => {
  const result = retrieveDocumentChunks([{
    documentId: 'doc-a',
    filename: 'annual-report.pdf',
    extractedText: 'legacy full text',
    chunks: [
      chunk(1, 'The company opened an office in 2020.'),
      chunk(8, 'Operating revenue increased by 18 percent during the fiscal year.'),
      chunk(9, 'Hiring continued across three regions.'),
    ],
  }], 'What happened to operating revenue?')

  assert.equal(result.length, 1)
  assert.match(result[0].extracted_text, /annual-report\.pdf; page 8/)
  assert.match(result[0].extracted_text, /revenue increased by 18 percent/)
  assert.doesNotMatch(result[0].extracted_text, /opened an office/)
})

test('retrieval includes relevant chunks from multiple selected PDFs without cross-account lookup', () => {
  const result = retrieveDocumentChunks([
    { documentId: 'doc-a', filename: 'a.pdf', chunks: [chunk(2, 'Project Atlas reduced energy usage by 12 percent.')], extractedText: '' },
    { documentId: 'doc-b', filename: 'b.pdf', chunks: [chunk(5, 'Project Atlas cut electricity consumption by 12 percent.')], extractedText: '' },
  ], 'How much energy did Project Atlas save?')

  assert.deepEqual(result.map((item) => item.document_id), ['doc-a', 'doc-b'])
  assert.match(result[0].extracted_text, /page 2/)
  assert.match(result[1].extracted_text, /page 5/)
})

test('explicit page questions retrieve that page and never fabricate a page match', () => {
  const document = {
    documentId: 'doc-pages', filename: 'sections.pdf', extractedText: '',
    chunks: [chunk(2, 'Page two: project schedule.'), chunk(8, 'Page eight: project budget.')],
  }
  const pageEight = retrieveDocumentChunks([document], 'What does page 8 say?')
  assert.match(pageEight[0].extracted_text, /page 8; extraction/)
  assert.match(pageEight[0].extracted_text, /project budget/)
  assert.doesNotMatch(pageEight[0].extracted_text, /project schedule/)

  const missing = retrieveDocumentChunks([document], 'What does page 9 say?')
  assert.match(missing[0].extracted_text, /no extracted passage is available for the requested page 9/)
})

test('summarization samples passages across the document instead of only opening pages', () => {
  const chunks = Array.from({ length: 24 }, (_, index) => chunk(index + 1, `Section ${index + 1} covers distinct findings and outcomes.`))
  const result = retrieveDocumentChunks([
    { documentId: 'doc-summary', filename: 'long.pdf', extractedText: '', chunks },
  ], 'Summarize this document with its main points', { maxPerDocumentCharacters: 400 })

  assert.equal(result.length, 1)
  const pages = [...result[0].extracted_text.matchAll(/page (\d+)/g)].map((match) => Number(match[1]))
  assert.ok(pages.length > 1)
  assert.ok(Math.max(...pages) > 15)
})

test('retrieval obeys context limits and legacy text never receives invented page numbers', () => {
  const result = retrieveDocumentChunks([
    { documentId: 'legacy-doc', filename: 'legacy.pdf', extractedText: 'A sufficiently useful legacy passage about climate adaptation.' },
  ], 'climate adaptation', { maxTotalCharacters: 500 })

  assert.match(result[0].extracted_text, /page number unavailable/)
  assert.doesNotMatch(result[0].extracted_text, /page 1\b/)
  assert.equal(tokenizeDocumentQuery('What is climate adaptation?').includes('adaptation'), true)
  assert.ok(result.reduce((sum, item) => sum + item.extracted_text.length, 0) <= 500)
})
