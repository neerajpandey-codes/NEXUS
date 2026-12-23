import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  deleteConversationDocuments,
  deleteStoredDocument,
  getConversationDocumentContext,
  loadConversationDocuments,
  countUserDocuments,
  saveExtractedDocument,
} from './documentStorage.js'

const USER_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const USER_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'

class FakeTransaction {
  pending = 0
  completeQueued = false

  constructor(records, indexes) {
    this.records = records
    this.indexes = indexes
  }

  request(operation) {
    const request = {}
    this.pending += 1
    queueMicrotask(() => {
      try {
        request.result = operation()
        request.onsuccess?.()
      } catch (error) {
        request.error = error
        request.onerror?.()
      } finally {
        this.pending -= 1
        this.completeWhenIdle()
      }
    })
    return request
  }

  completeWhenIdle() {
    if (this.pending || this.completeQueued) return
    this.completeQueued = true
    queueMicrotask(() => this.oncomplete?.())
  }

  objectStore() {
    const records = this.records
    return {
      put: (record) => this.request(() => records.set(record.key, record)),
      delete: (key) => this.request(() => records.delete(key)),
      indexNames: { contains: (name) => this.indexes.has(name) },
      createIndex: (name) => this.indexes.add(name),
      index: (name) => ({
        count: (key) => this.request(() => [...records.values()].filter((record) => record.ownerUserId === key).length),
        getAll: (key) => this.request(() => [...records.values()].filter((record) => (
          name === 'ownerConversation'
            ? record.ownerUserId === key[0] && record.conversationId === key[1]
            : name === 'ownerUserId'
              ? record.ownerUserId === key
            : record.conversationId === key
        ))),
      }),
    }
  }
}

class FakeIndexedDB {
  records = new Map()
  indexes = new Set(['conversationId'])

  open(_name, version) {
    const request = {}
    queueMicrotask(() => {
      request.result = {
        objectStoreNames: { contains: () => true },
        createObjectStore: () => ({
          indexNames: { contains: (name) => this.indexes.has(name) },
          createIndex: (name) => this.indexes.add(name),
        }),
        transaction: () => new FakeTransaction(this.records, this.indexes),
        close() {},
      }
      request.transaction = {
        objectStore: () => ({
          indexNames: { contains: (name) => this.indexes.has(name) },
          createIndex: (name) => this.indexes.add(name),
        }),
      }
      request.onupgradeneeded?.({ oldVersion: Math.max(0, version - 1), newVersion: version })
      request.onsuccess?.()
    })
    return request
  }
}

const document = (documentId, extractedText) => ({
  documentId,
  filename: `${documentId}.pdf`,
  pageCount: 2,
  characterCount: extractedText.length,
  extractedText,
})

test('extracted text is associated with its owner and conversation in IndexedDB', async () => {
  const indexedDB = new FakeIndexedDB()
  const source = document('doc-a', 'Text for conversation A')

  await saveExtractedDocument(USER_A, 'conversation-a', source, indexedDB)

  assert.deepEqual(await loadConversationDocuments(USER_A, 'conversation-a', indexedDB), [
    { ...source, processingStatus: 'ready', pages: [], chunks: [], ownerUserId: USER_A, conversationId: 'conversation-a', key: `["${USER_A}","conversation-a","doc-a"]` },
  ])
  assert.deepEqual(await loadConversationDocuments(USER_A, 'conversation-b', indexedDB), [])
})

test('documents for different conversations remain isolated', async () => {
  const indexedDB = new FakeIndexedDB()
  await saveExtractedDocument(USER_A, 'conversation-a', document('same-id', 'A text'), indexedDB)
  await saveExtractedDocument(USER_A, 'conversation-b', document('same-id', 'B text'), indexedDB)

  assert.equal((await loadConversationDocuments(USER_A, 'conversation-a', indexedDB))[0].extractedText, 'A text')
  assert.equal((await loadConversationDocuments(USER_A, 'conversation-b', indexedDB))[0].extractedText, 'B text')
})

test('same conversation and document IDs remain isolated across user accounts', async () => {
  const indexedDB = new FakeIndexedDB()
  await saveExtractedDocument(USER_A, 'same-conversation', document('same-doc', 'User A PDF'), indexedDB)
  await saveExtractedDocument(USER_B, 'same-conversation', document('same-doc', 'User B PDF'), indexedDB)

  assert.equal((await loadConversationDocuments(USER_A, 'same-conversation', indexedDB))[0].extractedText, 'User A PDF')
  assert.equal((await loadConversationDocuments(USER_B, 'same-conversation', indexedDB))[0].extractedText, 'User B PDF')
  await deleteStoredDocument(USER_A, 'same-conversation', 'same-doc', indexedDB)
  assert.equal((await loadConversationDocuments(USER_A, 'same-conversation', indexedDB)).length, 0)
  assert.equal((await loadConversationDocuments(USER_B, 'same-conversation', indexedDB))[0].extractedText, 'User B PDF')
})

test('analytics document count is scoped to the active owner across conversations', async () => {
  const indexedDB = new FakeIndexedDB()
  await saveExtractedDocument(USER_A, 'conversation-a', document('doc-a', 'A text'), indexedDB)
  await saveExtractedDocument(USER_A, 'conversation-b', document('doc-b', 'A other text'), indexedDB)
  await saveExtractedDocument(USER_B, 'conversation-a', document('doc-c', 'B text'), indexedDB)

  assert.equal(await countUserDocuments(USER_A, indexedDB), 2)
  assert.equal(await countUserDocuments(USER_B, indexedDB), 1)
})

test('analytics PDF count rejects missing or malformed account IDs', async () => {
  assert.throws(() => countUserDocuments(null, new FakeIndexedDB()), /valid signed-in NEXUS account/)
  assert.throws(() => countUserDocuments('not-a-uuid', new FakeIndexedDB()), /valid signed-in NEXUS account/)
})

test('removing one document deletes only that conversation document', async () => {
  const indexedDB = new FakeIndexedDB()
  await saveExtractedDocument(USER_A, 'conversation-a', document('doc-a', 'A'), indexedDB)
  await saveExtractedDocument(USER_A, 'conversation-a', document('doc-b', 'B'), indexedDB)
  await saveExtractedDocument(USER_A, 'conversation-b', document('doc-a', 'Other conversation'), indexedDB)

  await deleteStoredDocument(USER_A, 'conversation-a', 'doc-a', indexedDB)

  assert.deepEqual((await loadConversationDocuments(USER_A, 'conversation-a', indexedDB)).map((item) => item.documentId), ['doc-b'])
  assert.equal((await loadConversationDocuments(USER_A, 'conversation-b', indexedDB))[0].extractedText, 'Other conversation')
})

test('deleting a conversation removes all of its stored documents only', async () => {
  const indexedDB = new FakeIndexedDB()
  await saveExtractedDocument(USER_A, 'conversation-a', document('doc-a', 'A'), indexedDB)
  await saveExtractedDocument(USER_A, 'conversation-a', document('doc-b', 'B'), indexedDB)
  await saveExtractedDocument(USER_A, 'conversation-b', document('doc-c', 'C'), indexedDB)

  await deleteConversationDocuments(USER_A, 'conversation-a', indexedDB)

  assert.deepEqual(await loadConversationDocuments(USER_A, 'conversation-a', indexedDB), [])
  assert.equal((await loadConversationDocuments(USER_A, 'conversation-b', indexedDB))[0].documentId, 'doc-c')
})

test('IndexedDB failures reject with a readable storage error', async () => {
  await assert.rejects(loadConversationDocuments(USER_A, 'conversation-a', null), /IndexedDB/)
})

test('request context uses multiple documents belonging only to the active conversation', async () => {
  const indexedDB = new FakeIndexedDB()
  const first = document('doc-a', 'A text')
  const second = document('doc-b', 'B text')
  await saveExtractedDocument(USER_A, 'conversation-a', first, indexedDB)
  await saveExtractedDocument(USER_A, 'conversation-a', second, indexedDB)
  await saveExtractedDocument(USER_B, 'conversation-b', document('doc-c', 'Private B text'), indexedDB)

  const context = await getConversationDocumentContext(USER_A, 'conversation-a', [first, second], indexedDB)

  assert.deepEqual(context, [
    { document_id: 'doc-a', filename: 'doc-a.pdf', extracted_text: 'A text' },
    { document_id: 'doc-b', filename: 'doc-b.pdf', extracted_text: 'B text' },
  ])
  assert.equal(JSON.stringify(context).includes('Private B text'), false)
})

test('page-aware retrieval only reads selected owner and conversation chunks', async () => {
  const indexedDB = new FakeIndexedDB()
  const own = {
    ...document('doc-a', 'Unrelated old text.'),
    chunks: [{ chunkId: 'a-1', pageNumber: 3, extractionMethod: 'ocr', text: 'The contract renews each September.' }],
  }
  const privateOtherUser = {
    ...document('doc-b', 'Private account data.'),
    chunks: [{ chunkId: 'b-1', pageNumber: 8, extractionMethod: 'selectable_text', text: 'The password is not part of this account.' }],
  }
  await saveExtractedDocument(USER_A, 'conversation-a', own, indexedDB)
  await saveExtractedDocument(USER_B, 'conversation-a', privateOtherUser, indexedDB)

  const context = await getConversationDocumentContext(
    USER_A,
    'conversation-a',
    [own],
    indexedDB,
    { query: 'When does the contract renew?' },
  )

  assert.equal(context.length, 1)
  assert.match(context[0].extracted_text, /page 3; extraction: ocr/)
  assert.match(context[0].extracted_text, /each September/)
  assert.equal(JSON.stringify(context).includes('password'), false)
})

test('removed documents are omitted from later request context', async () => {
  const indexedDB = new FakeIndexedDB()
  const removed = document('doc-remove', 'Do not send')
  const retained = document('doc-keep', 'Send this')
  await saveExtractedDocument(USER_A, 'conversation-a', removed, indexedDB)
  await saveExtractedDocument(USER_A, 'conversation-a', retained, indexedDB)
  await deleteStoredDocument(USER_A, 'conversation-a', removed.documentId, indexedDB)

  const context = await getConversationDocumentContext(USER_A, 'conversation-a', [retained], indexedDB)

  assert.deepEqual(context.map((item) => item.extracted_text), ['Send this'])
})

test('document context fails closed when IndexedDB cannot be read or a record is missing', async () => {
  const metadata = [{ documentId: 'doc-a', filename: 'doc-a.pdf' }]
  await assert.rejects(
    getConversationDocumentContext(USER_A, 'conversation-a', metadata, null),
    /message was not sent/,
  )

  const indexedDB = new FakeIndexedDB()
  await assert.rejects(
    getConversationDocumentContext(USER_A, 'conversation-a', metadata, indexedDB),
    /is unavailable/,
  )
})

test('account without matching PDF records cannot retrieve another user context', async () => {
  const indexedDB = new FakeIndexedDB()
  const privateDocument = document('private-doc', 'Private user B PDF')
  await saveExtractedDocument(USER_B, 'shared-conversation', privateDocument, indexedDB)

  await assert.rejects(
    getConversationDocumentContext(USER_A, 'shared-conversation', [privateDocument], indexedDB),
    /message was not sent/,
  )
})

test('version upgrade adds the owner index while preserving unscoped legacy records', async () => {
  const indexedDB = new FakeIndexedDB()
  const legacyRecord = {
    key: '["conversation-a","legacy-doc"]',
    conversationId: 'conversation-a',
    documentId: 'legacy-doc',
    extractedText: 'Unassigned legacy PDF text',
  }
  indexedDB.records.set(legacyRecord.key, legacyRecord)

  assert.deepEqual(await loadConversationDocuments(USER_A, 'conversation-a', indexedDB), [])
  assert.equal(await countUserDocuments(USER_A, indexedDB), 0)
  assert.deepEqual(indexedDB.records.get(legacyRecord.key), legacyRecord)
  assert.equal(indexedDB.indexes.has('ownerConversation'), true)
  assert.equal(indexedDB.indexes.has('ownerUserId'), true)
})

test('document storage refuses missing or malformed user identities', async () => {
  const indexedDB = new FakeIndexedDB()
  assert.throws(
    () => saveExtractedDocument(null, 'conversation-a', document('doc-a', 'text'), indexedDB),
    /valid signed-in NEXUS account/,
  )
  assert.throws(() => loadConversationDocuments('not-a-uuid', 'conversation-a', indexedDB), /valid signed-in/)
  assert.throws(() => deleteConversationDocuments('', 'conversation-a', indexedDB), /valid signed-in/)
})
