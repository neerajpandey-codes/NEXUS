import { retrieveDocumentChunks } from './documentRetrieval.js'

const DATABASE_NAME = 'nexus-chat-documents'
const DATABASE_VERSION = 4
const STORE_NAME = 'documents'
const OWNER_CONVERSATION_INDEX = 'ownerConversation'
const OWNER_INDEX = 'ownerUserId'
const USER_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const requireUserId = (userId) => {
  if (typeof userId !== 'string' || !USER_ID_PATTERN.test(userId)) {
    throw new Error('A valid signed-in NEXUS account is required for browser document storage.')
  }
  return userId.toLowerCase()
}

const requestResult = (request) => new Promise((resolve, reject) => {
  request.onsuccess = () => resolve(request.result)
  request.onerror = () => reject(request.error || new Error('Browser document storage request failed.'))
})

const transactionComplete = (transaction) => new Promise((resolve, reject) => {
  transaction.oncomplete = () => resolve()
  transaction.onerror = () => reject(transaction.error || new Error('Browser document storage transaction failed.'))
  transaction.onabort = () => reject(transaction.error || new Error('Browser document storage transaction was cancelled.'))
})

const openDatabase = (factory = globalThis.indexedDB) => new Promise((resolve, reject) => {
  if (!factory) {
    reject(new Error('This browser does not provide IndexedDB.'))
    return
  }
  let request
  try {
    request = factory.open(DATABASE_NAME, DATABASE_VERSION)
  } catch {
    reject(new Error('Browser document storage is unavailable.'))
    return
  }
  request.onupgradeneeded = () => {
    const database = request.result
    const store = database.objectStoreNames.contains(STORE_NAME)
      ? request.transaction.objectStore(STORE_NAME)
      : database.createObjectStore(STORE_NAME, { keyPath: 'key' })
    if (!store.indexNames.contains('conversationId')) {
      store.createIndex('conversationId', 'conversationId', { unique: false })
    }
    if (!store.indexNames.contains(OWNER_CONVERSATION_INDEX)) {
      store.createIndex(OWNER_CONVERSATION_INDEX, ['ownerUserId', 'conversationId'], { unique: false })
    }
    if (!store.indexNames.contains(OWNER_INDEX)) {
      store.createIndex(OWNER_INDEX, 'ownerUserId', { unique: false })
    }
  }
  request.onsuccess = () => {
    request.result.onversionchange = () => request.result.close()
    resolve(request.result)
  }
  request.onerror = () => reject(new Error('Browser document storage could not be opened.'))
  request.onblocked = () => reject(new Error('Browser document storage is blocked by another tab.'))
})

const recordKey = (userId, conversationId, documentId) => JSON.stringify([userId, conversationId, documentId])

const withDatabase = async (factory, operation) => {
  const database = await openDatabase(factory)
  try {
    return await operation(database)
  } catch {
    throw new Error('Browser document storage failed. Check available storage and try again.')
  } finally {
    database.close()
  }
}

export function saveExtractedDocument(userId, conversationId, document, factory = globalThis.indexedDB) {
  const ownerUserId = requireUserId(userId)
  return withDatabase(factory, async (database) => {
    const transaction = database.transaction(STORE_NAME, 'readwrite')
    const done = transactionComplete(transaction)
    transaction.objectStore(STORE_NAME).put({
      key: recordKey(ownerUserId, conversationId, document.documentId),
      ownerUserId,
      conversationId,
      documentId: document.documentId,
      filename: document.filename,
      pageCount: document.pageCount,
      characterCount: document.characterCount,
      extractedText: document.extractedText,
      processingStatus: document.processingStatus ?? 'ready',
      pages: Array.isArray(document.pages) ? document.pages : [],
      chunks: Array.isArray(document.chunks)
        ? document.chunks.map((chunk) => ({ ...chunk, documentId: document.documentId }))
        : [],
    })
    await done
  })
}

export function loadConversationDocuments(userId, conversationId, factory = globalThis.indexedDB) {
  const ownerUserId = requireUserId(userId)
  return withDatabase(factory, async (database) => {
    const transaction = database.transaction(STORE_NAME, 'readonly')
    const done = transactionComplete(transaction)
    const request = transaction.objectStore(STORE_NAME).index(OWNER_CONVERSATION_INDEX)
      .getAll([ownerUserId, conversationId])
    const records = await requestResult(request)
    await done
    return records.filter((record) => (
      record?.ownerUserId === ownerUserId
      && record?.conversationId === conversationId
      && typeof record.documentId === 'string'
      && typeof record.extractedText === 'string'
      && (!record.chunks || Array.isArray(record.chunks))
    )).map((record) => ({
      ...record,
      pages: Array.isArray(record.pages) ? record.pages.filter((page) => (
        Number.isInteger(page?.pageNumber) && page.pageNumber > 0
        && Number.isInteger(page.characterCount) && page.characterCount >= 0
        && ['selectable_text', 'ocr', 'mixed', 'none'].includes(page.extractionMethod)
      )) : [],
      chunks: Array.isArray(record.chunks) ? record.chunks.filter((chunk) => (
        chunk && typeof chunk.text === 'string' && chunk.text.trim()
        && chunk.text.length <= 6000
        && (!chunk.documentId || chunk.documentId === record.documentId)
        && Number.isInteger(chunk.pageNumber) && chunk.pageNumber > 0
        && ['selectable_text', 'ocr', 'mixed'].includes(chunk.extractionMethod)
      )).map((chunk) => ({ ...chunk, documentId: record.documentId })) : [],
    }))
  })
}

/** Count only the active user's PDF records without loading extracted text. */
export function countUserDocuments(userId, factory = globalThis.indexedDB) {
  const ownerUserId = requireUserId(userId)
  return withDatabase(factory, async (database) => {
    const transaction = database.transaction(STORE_NAME, 'readonly')
    const done = transactionComplete(transaction)
    const count = await requestResult(
      transaction.objectStore(STORE_NAME).index(OWNER_INDEX).count(ownerUserId),
    )
    await done
    return count
  })
}

export async function getConversationDocumentContext(
  userId,
  conversationId,
  documentMetadata,
  factory = globalThis.indexedDB,
  { query = null, maxTotalCharacters = 30_000 } = {},
) {
  const ownerUserId = requireUserId(userId)
  if (!documentMetadata.length) return []
  if (documentMetadata.length > 3) {
    throw new Error('A maximum of three PDFs can be used in one request. Remove a PDF and try again.')
  }

  let storedDocuments
  try {
    storedDocuments = await loadConversationDocuments(ownerUserId, conversationId, factory)
  } catch {
    throw new Error('Could not read this conversation\'s PDFs from browser storage. The message was not sent.')
  }
  const byId = new Map(storedDocuments.map((document) => [document.documentId, document]))
  const documents = documentMetadata.map((metadata) => {
    const document = byId.get(metadata.documentId)
    if (!document || !document.extractedText.trim()) {
      throw new Error(`Saved PDF "${metadata.filename}" is unavailable. The message was not sent.`)
    }
    return {
      documentId: document.documentId,
      filename: metadata.filename,
      extractedText: document.extractedText,
      pages: Array.isArray(document.pages) ? document.pages : [],
      chunks: Array.isArray(document.chunks) ? document.chunks : [],
    }
  })
  if (typeof query !== 'string') {
    return documents.map((document) => ({
      document_id: document.documentId,
      filename: document.filename,
      extracted_text: document.extractedText,
    }))
  }
  return retrieveDocumentChunks(documents, query, { maxTotalCharacters })
}

export function deleteStoredDocument(userId, conversationId, documentId, factory = globalThis.indexedDB) {
  const ownerUserId = requireUserId(userId)
  return withDatabase(factory, async (database) => {
    const transaction = database.transaction(STORE_NAME, 'readwrite')
    const done = transactionComplete(transaction)
    transaction.objectStore(STORE_NAME).delete(recordKey(ownerUserId, conversationId, documentId))
    await done
  })
}

export function deleteConversationDocuments(userId, conversationId, factory = globalThis.indexedDB) {
  const ownerUserId = requireUserId(userId)
  return withDatabase(factory, async (database) => {
    const transaction = database.transaction(STORE_NAME, 'readwrite')
    const done = transactionComplete(transaction)
    const store = transaction.objectStore(STORE_NAME)
    const request = store.index(OWNER_CONVERSATION_INDEX).getAll([ownerUserId, conversationId])
    await new Promise((resolve, reject) => {
      request.onsuccess = () => {
        request.result.forEach((record) => {
          if (record?.ownerUserId === ownerUserId && record?.conversationId === conversationId) {
            store.delete(record.key)
          }
        })
        resolve()
      }
      request.onerror = () => reject(request.error || new Error('Browser document cleanup failed.'))
    })
    await done
  })
}
