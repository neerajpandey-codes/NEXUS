import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import react from '@vitejs/plugin-react'
import { createServer } from 'vite'

const vite = await createServer({
  configFile: false,
  root: process.cwd(),
  plugins: [react()],
  server: { middlewareMode: true, hmr: false },
  appType: 'custom',
})
const { default: ChatMessage } = await vite.ssrLoadModule('/src/components/chat/ChatMessage.jsx')
const { default: TaskProposalCard } = await vite.ssrLoadModule('/src/components/chat/TaskProposalCard.jsx')

after(async () => vite.close())

test('decorative SVG icons do not leak the text "svg" into the visible message', () => {
  const markup = renderToStaticMarkup(createElement(ChatMessage, {
    message: { id: 'assistant-1', role: 'assistant', content: 'Hello from NEXUS.' },
  }))
  const visibleText = markup
    .replace(/<svg\b[^>]*>[\s\S]*?<\/svg>/gi, ' ')
    .replace(/<[^>]*>/g, ' ')
    .replace(/\s+/g, ' ')

  assert.match(visibleText, /Hello from NEXUS\./)
  assert.doesNotMatch(visibleText, /\bsvg\b/i)
})

test('assistant Markdown is rendered as elements after message text reaches ChatMessage', () => {
  const markup = renderToStaticMarkup(createElement(ChatMessage, {
    message: { id: 'assistant-2', role: 'assistant', content: 'Use \\*\\*bold\\*\\* and:\n\\* one\n\\* two' },
  }))

  assert.match(markup, /<strong[^>]*>bold<\/strong>/)
  assert.match(markup, /<ul[^>]*>[\s\S]*<li[^>]*>one<\/li>[\s\S]*<li[^>]*>two<\/li>[\s\S]*<\/ul>/)
  assert.doesNotMatch(markup, /\\\*\\\*bold\\\*\\\*/)
})

test('task proposal card clearly requires confirmation and exposes cancel before persistence', () => {
  const markup = renderToStaticMarkup(createElement(TaskProposalCard, {
    proposal: { title: 'Practise DSA', description: '', dueAt: null, timezone: 'UTC' },
    status: 'pending', onConfirm() {}, onCancel() {},
  }))
  assert.match(markup, /Task proposal · review before saving/)
  assert.match(markup, /Practise DSA/)
  assert.match(markup, /Confirm and save/)
  assert.match(markup, /Cancel/)
  assert.match(markup, /Nothing is saved until you confirm/)
})

test('ChatMessage renders the proposal card when the API task proposal is attached to an assistant message', () => {
  const markup = renderToStaticMarkup(createElement(ChatMessage, {
    message: {
      id: 'assistant-task-proposal', role: 'assistant',
      content: 'I can create this task for you. Please review the details and confirm if you want me to save it.',
      taskProposal: {
        title: 'Practise DSA', description: '', dueAt: '2030-04-05T18:00:00Z',
        timezone: 'UTC', confirmationKey: '11111111-1111-4111-8111-111111111111', status: 'pending',
      },
    },
    onConfirmTask: () => {},
    onCancelTask: () => {},
  }))
  assert.match(markup, /I can create this task for you/)
  assert.match(markup, /review before saving/)
  assert.match(markup, /Practise DSA/)
  assert.match(markup, /Confirm and save/)
  assert.match(markup, /Cancel/)
})

test('task proposal card distinguishes saving and successful persistence', () => {
  const proposal = { title: 'Practise DSA', description: '', dueAt: null, timezone: 'UTC' }
  const saving = renderToStaticMarkup(createElement(TaskProposalCard, { proposal, status: 'saving' }))
  const saved = renderToStaticMarkup(createElement(TaskProposalCard, { proposal, status: 'saved' }))
  assert.match(saving, /Saving your confirmed task/)
  assert.match(saved, /Task saved\. You can find it in My Tasks\./)
  assert.doesNotMatch(saved, /Confirm and save/)
})

test('task edit proposal card shows only changed task fields and requires explicit confirmation', () => {
  const markup = renderToStaticMarkup(createElement(ChatMessage, {
    message: {
      id: 'assistant-edit-proposal', role: 'assistant',
      content: 'I found the task and prepared the requested changes. Review the proposal and confirm before I save it.',
      taskEditProposal: {
        taskId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        expectedUpdatedAt: '2030-04-01T00:00:00Z',
        clearDue: false,
        existing: {
          id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', title: 'Practise DSA', description: '',
          dueAt: '2030-04-05T12:30:00Z', timezone: 'UTC', status: 'pending',
          createdAt: '2030-04-01T00:00:00Z', updatedAt: '2030-04-01T00:00:00Z', completedAt: null,
        },
        updates: { dueAt: '2030-04-05T19:00:00Z', timezone: 'UTC' },
        confirmationKey: '11111111-1111-4111-8111-111111111111', status: 'pending',
      },
    },
    onConfirmTaskEdit() {}, onCancelTaskEdit() {},
  }))
  assert.match(markup, /Task edit proposal/)
  assert.match(markup, /Schedule/)
  assert.match(markup, /12:30 pm/)
  assert.match(markup, /7:00 pm/)
  assert.match(markup, /Confirm and update/)
  assert.match(markup, /Cancel/)
  assert.match(markup, /Nothing changes until you confirm/)
  assert.doesNotMatch(markup, /Title[\s\S]{0,40}Practise DSA/)
})
