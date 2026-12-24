import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

const styles = readFileSync(new URL('../../index.css', import.meta.url), 'utf8')

test('app text fields are scoped to the NEXUS theme with dark surfaces and visible caret/text', () => {
  assert.match(styles, /\.nexus-app :is\([\s\S]*?textarea,[\s\S]*?select,[\s\S]*?\[contenteditable='true'\][\s\S]*?\)\s*\{[\s\S]*?color:\s*rgb\(var\(--nexus-text\)\)[\s\S]*?background-color:\s*rgb\(var\(--nexus-input\)\)[\s\S]*?caret-color:\s*rgb\(var\(--nexus-cyan\)\)[\s\S]*?color-scheme:\s*dark/)
  assert.match(styles, /--nexus-background:\s*12 13 15/)
  assert.match(styles, /--nexus-panel:\s*20 21 25/)
  assert.match(styles, /--nexus-border:\s*44 47 54/)
  assert.match(styles, /--nexus-cyan:\s*125 170 200/)
})

test('native option lists and WebKit autofill keep readable dark colors', () => {
  assert.match(styles, /\.nexus-app select option,[\s\S]*?background-color:\s*rgb\(var\(--nexus-elevated\)\)/)
  assert.match(styles, /input:-webkit-autofill[\s\S]*?-webkit-text-fill-color:\s*rgb\(var\(--nexus-text\)\)[\s\S]*?-webkit-box-shadow:\s*0 0 0 1000px rgb\(var\(--nexus-input\)\) inset/)
  assert.match(styles, /\.nexus-app :is\(input[^\n]*\):disabled[\s\S]*?background-color:\s*rgb\(var\(--nexus-panel\)\)/)
})
