import assert from 'node:assert/strict'
import { test } from 'node:test'
import { activateModalFocus } from './useModalFocus.js'

class FakeElement {
  constructor(document, { focusable = false, label = '' } = {}) {
    this.ownerDocument = document
    this.focusable = focusable
    this.label = label
    this.children = []
    this.parentElement = null
    this.attributes = new Map()
    this.inert = false
    this.disabled = false
    this.hidden = false
    this.tabIndex = focusable ? 0 : -1
    this.isConnected = true
  }

  append(child) {
    child.parentElement = this
    this.children.push(child)
    return child
  }

  contains(target) {
    return this === target || this.children.some((child) => child.contains(target))
  }

  querySelectorAll() {
    return this.children.flatMap((child) => [
      ...(child.focusable ? [child] : []),
      ...child.querySelectorAll(),
    ])
  }

  focus() {
    this.ownerDocument.activeElement = this
  }

  getAttribute(name) { return this.attributes.get(name) ?? null }
  setAttribute(name, value) { this.attributes.set(name, value) }
  removeAttribute(name) { this.attributes.delete(name) }
  hasAttribute(name) { return this.attributes.has(name) }
}

class FakeDocument {
  constructor() {
    this.listeners = new Map()
    this.body = new FakeElement(this)
    this.activeElement = this.body
    this.fallback = null
  }

  addEventListener(type, listener) {
    const listeners = this.listeners.get(type) ?? new Set()
    listeners.add(listener)
    this.listeners.set(type, listeners)
  }

  removeEventListener(type, listener) { this.listeners.get(type)?.delete(listener) }
  querySelector() { return this.fallback }

  press(key, { shiftKey = false } = {}) {
    let prevented = false
    const event = { key, shiftKey, preventDefault() { prevented = true } }
    for (const listener of this.listeners.get('keydown') ?? []) listener(event)
    return prevented
  }
}

function createDialogFixture() {
  const document = new FakeDocument()
  const app = document.body.append(new FakeElement(document))
  const background = app.append(new FakeElement(document))
  const trigger = background.append(new FakeElement(document, { focusable: true, label: 'open' }))
  const fallback = background.append(new FakeElement(document, { label: 'main fallback' }))
  fallback.setAttribute('data-modal-focus-fallback', '')
  document.fallback = fallback
  const dialog = app.append(new FakeElement(document, { label: 'dialog' }))
  const first = dialog.append(new FakeElement(document, { focusable: true, label: 'close' }))
  const last = dialog.append(new FakeElement(document, { focusable: true, label: 'confirm' }))
  trigger.focus()
  return { document, background, trigger, fallback, dialog, first, last }
}

test('modal activation focuses its first control and makes background inert', () => {
  const fixture = createDialogFixture()
  const cleanup = activateModalFocus(fixture.dialog)

  assert.equal(fixture.document.activeElement, fixture.first)
  assert.equal(fixture.background.inert, true)
  assert.equal(fixture.background.hasAttribute('inert'), true)

  cleanup()
  assert.equal(fixture.background.inert, false)
  assert.equal(fixture.background.hasAttribute('inert'), false)
})

test('Tab and Shift+Tab wrap within the active dialog', () => {
  const fixture = createDialogFixture()
  const cleanup = activateModalFocus(fixture.dialog)

  fixture.last.focus()
  assert.equal(fixture.document.press('Tab'), true)
  assert.equal(fixture.document.activeElement, fixture.first)

  assert.equal(fixture.document.press('Tab', { shiftKey: true }), true)
  assert.equal(fixture.document.activeElement, fixture.last)

  cleanup()
})

test('Escape is handled by the active dialog callback', () => {
  const fixture = createDialogFixture()
  let closed = 0
  const cleanup = activateModalFocus(fixture.dialog, { onEscapeRef: { current: () => { closed += 1 } } })

  assert.equal(fixture.document.press('Escape'), true)
  assert.equal(closed, 1)
  cleanup()
})

test('closing restores focus to the original trigger', () => {
  const fixture = createDialogFixture()
  const cleanup = activateModalFocus(fixture.dialog)
  cleanup()

  assert.equal(fixture.document.activeElement, fixture.trigger)
})

test('closing falls back to the page when the original trigger no longer exists', () => {
  const fixture = createDialogFixture()
  const cleanup = activateModalFocus(fixture.dialog)
  fixture.trigger.isConnected = false
  cleanup()

  assert.equal(fixture.document.activeElement, fixture.fallback)
})
