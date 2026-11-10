import { useEffect, useRef } from 'react'

const FOCUSABLE_SELECTOR = [
  'a[href]',
  'area[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(',')

const modalStack = []
const inertedElements = new Map()

function restoreBackground() {
  for (const [element, wasInert] of inertedElements) {
    element.inert = wasInert
    if (wasInert) element.setAttribute?.('inert', '')
    else element.removeAttribute?.('inert')
  }
  inertedElements.clear()
}

function isolateBackground(container) {
  restoreBackground()
  const doc = container.ownerDocument
  let branch = container
  let parent = branch.parentElement

  while (parent) {
    for (const sibling of parent.children ?? []) {
      if (sibling === branch || sibling.hasAttribute?.('data-modal-backdrop')) continue
      if (!inertedElements.has(sibling)) inertedElements.set(sibling, Boolean(sibling.inert))
      sibling.inert = true
      sibling.setAttribute?.('inert', '')
    }
    if (parent === doc.body) break
    branch = parent
    parent = parent.parentElement
  }
}

function getFocusableElements(container) {
  return [...container.querySelectorAll(FOCUSABLE_SELECTOR)].filter((element) => (
    !element.disabled
    && !element.hidden
    && element.getAttribute('aria-hidden') !== 'true'
    && element.tabIndex >= 0
  ))
}

function focusElement(element) {
  if (element && element.isConnected !== false && typeof element.focus === 'function') element.focus()
}

function focusInitial(entry) {
  const explicit = entry.initialFocusRef?.current
  const focusable = getFocusableElements(entry.container)
  focusElement(explicit ?? focusable[0] ?? entry.container)
}

function focusFallback(entry) {
  const parentEntry = modalStack.at(-1)
  const fallback = entry.fallbackRef?.current
    ?? parentEntry?.container
    ?? entry.container.ownerDocument.querySelector('[data-modal-focus-fallback]')
    ?? entry.container.ownerDocument.body
  focusElement(fallback)
}

function handleKeyDown(entry, event) {
  if (modalStack.at(-1) !== entry) return
  if (event.key === 'Escape' && entry.onEscapeRef.current) {
    event.preventDefault()
    entry.onEscapeRef.current()
    return
  }
  if (event.key !== 'Tab') return

  const focusable = getFocusableElements(entry.container)
  if (focusable.length === 0) {
    event.preventDefault()
    focusElement(entry.container)
    return
  }

  const first = focusable[0]
  const last = focusable[focusable.length - 1]
  const active = entry.container.ownerDocument.activeElement
  if (event.shiftKey && (active === first || !entry.container.contains(active))) {
    event.preventDefault()
    focusElement(last)
  } else if (!event.shiftKey && (active === last || !entry.container.contains(active))) {
    event.preventDefault()
    focusElement(first)
  }
}

/** DOM-level modal behavior, exported separately to allow focused unit tests. */
export function activateModalFocus(container, { onEscapeRef, initialFocusRef, fallbackRef } = {}) {
  if (!container) return () => {}
  const doc = container.ownerDocument
  const entry = {
    container,
    onEscapeRef: onEscapeRef ?? { current: undefined },
    initialFocusRef,
    fallbackRef,
    previousFocus: doc.activeElement,
    listener: null,
  }
  entry.listener = (event) => handleKeyDown(entry, event)
  modalStack.push(entry)
  isolateBackground(container)
  doc.addEventListener('keydown', entry.listener, true)
  focusInitial(entry)

  return () => {
    doc.removeEventListener('keydown', entry.listener, true)
    const index = modalStack.indexOf(entry)
    if (index >= 0) modalStack.splice(index, 1)
    if (modalStack.length > 0) isolateBackground(modalStack.at(-1).container)
    else restoreBackground()

    if (entry.previousFocus?.isConnected !== false && entry.previousFocus) {
      focusElement(entry.previousFocus)
    } else {
      focusFallback(entry)
    }
  }
}

export function useModalFocus({ active = true, onEscape, initialFocusRef, fallbackRef } = {}) {
  const containerRef = useRef(null)
  const onEscapeRef = useRef(onEscape)
  onEscapeRef.current = onEscape

  useEffect(() => {
    if (!active || !containerRef.current) return undefined
    return activateModalFocus(containerRef.current, { onEscapeRef, initialFocusRef, fallbackRef })
  }, [active, fallbackRef, initialFocusRef])

  return containerRef
}
