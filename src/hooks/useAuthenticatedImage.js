import { useEffect, useState } from 'react'
import { fetchImageContent } from '../lib/api.js'

export function createImageObjectUrlCache({
  loadBlob = fetchImageContent,
  urlApi = globalThis.URL,
  schedule = globalThis.setTimeout,
  cancel = globalThis.clearTimeout,
} = {}) {
  const entries = new Map()

  const dispose = (imageId, entry) => {
    if (entry.refs !== 0 || entries.get(imageId) !== entry) return
    entry.disposed = true
    if (entry.objectUrl) urlApi.revokeObjectURL(entry.objectUrl)
    else entry.controller.abort()
    entries.delete(imageId)
  }

  return {
    acquire(imageId) {
      let entry = entries.get(imageId)
      if (!entry) {
        const controller = new AbortController()
        entry = {
          controller,
          refs: 0,
          objectUrl: null,
          disposeTimer: null,
          disposed: false,
          promise: null,
        }
        entries.set(imageId, entry)
        entry.promise = Promise.resolve()
          .then(() => loadBlob(imageId, { signal: controller.signal }))
          .then((blob) => {
            if (entry.disposed || entries.get(imageId) !== entry) {
              throw new DOMException('Image loading was cancelled.', 'AbortError')
            }
            entry.objectUrl = urlApi.createObjectURL(blob)
            return entry.objectUrl
          })
          .catch((error) => {
            if (entries.get(imageId) === entry) entries.delete(imageId)
            throw error
          })
      }

      if (entry.disposeTimer !== null) {
        cancel(entry.disposeTimer)
        entry.disposeTimer = null
      }
      entry.refs += 1
      let released = false
      return {
        promise: entry.promise,
        release() {
          if (released) return
          released = true
          entry.refs = Math.max(0, entry.refs - 1)
          if (entry.refs === 0 && entry.disposeTimer === null) {
            // Let StrictMode's immediate effect replay reacquire this entry before
            // aborting its request or revoking its object URL.
            entry.disposeTimer = schedule(() => dispose(imageId, entry), 0)
          }
        },
      }
    },
    get size() {
      return entries.size
    },
  }
}

const imageObjectUrlCache = createImageObjectUrlCache()

export function useAuthenticatedImage(imageId, { enabled = true } = {}) {
  const [retryCount, setRetryCount] = useState(0)
  const [resource, setResource] = useState({ imageId: null, status: 'idle', url: null, error: '' })

  useEffect(() => {
    if (!enabled || !imageId) {
      setResource({ imageId, status: 'idle', url: null, error: '' })
      return undefined
    }

    let active = true
    setResource({ imageId, status: 'loading', url: null, error: '' })
    const lease = imageObjectUrlCache.acquire(imageId)
    lease.promise.then((url) => {
      if (active) setResource({ imageId, status: 'ready', url, error: '' })
    }).catch((error) => {
      if (active && error?.name !== 'AbortError') {
        setResource({
          imageId,
          status: 'error',
          url: null,
          error: error?.message || 'The saved image could not be loaded. Please try again.',
        })
      }
    })

    return () => {
      active = false
      lease.release()
    }
  }, [enabled, imageId, retryCount])

  const current = resource.imageId === imageId && enabled
    ? resource
    : { imageId, status: enabled ? 'loading' : 'idle', url: null, error: '' }

  return {
    ...current,
    retry: () => setRetryCount((count) => count + 1),
  }
}
