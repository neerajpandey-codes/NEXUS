import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { AnimatePresence, motion } from 'framer-motion'
import { Cpu, PanelLeft, PanelRight, Sparkles, X } from 'lucide-react'
import { getConversationContext, initialConversations } from '../../data/chatData.js'
import ChatHistoryPanel from './ChatHistoryPanel.jsx'
import ChatMessage from './ChatMessage.jsx'
import ChatTypingIndicator from './TypingIndicator.jsx'
import ChatComposer from './ChatComposer.jsx'
import ChatEmptyState from './ChatEmptyState.jsx'
import GuestChatQuotaGate from './GuestChatQuotaGate.jsx'
import useSettingsPreferences from '../../hooks/useSettingsPreferences.js'
import { createVoiceOutput } from '../../lib/voice.js'
import { useAuth } from '../../context/AuthContext.js'
import { dispatchDashboardPrompt } from '../../lib/dashboardWorkspace.js'
import { resolveSelectedChatModel } from '../../lib/chatModelSelection.js'
import { createStudySession, createUserTask, deleteUserTask, executeActionProposal, fetchChatModelRegistry, fetchChatQuota, GuestChatQuotaError, sendChatMessage, updateUserTask, uploadPdf } from '../../lib/api.js'
import { useModalFocus } from '../../hooks/useModalFocus.js'
import {
  deleteConversationDocuments,
  deleteStoredDocument,
  getConversationDocumentContext,
  loadConversationDocuments,
  saveExtractedDocument,
} from '../../lib/documentStorage.js'
import {
  appendConversationMessage,
  attachDocumentToConversation,
  createConversation,
  deleteConversation,
  loadChatState,
  makeConversationTitle,
  renameConversation,
  removeDocumentFromConversation,
  saveChatState,
} from '../../lib/chatStorage.js'
import { browserTimeZone, notifyUserTasksUpdated } from '../../lib/personalWorkspace.js'
import {
  cancelTaskProposal as cancelTaskProposalAction,
  confirmTaskDeleteProposal as confirmTaskDeleteProposalAction,
  confirmTaskEditProposal as confirmTaskEditProposalAction,
  confirmActionProposal as confirmActionProposalAction,
  confirmTaskProposal as confirmTaskProposalAction,
  confirmStudyProposal as confirmStudyProposalAction,
} from '../../lib/taskProposalFlow.js'

function ChatSessionGate({ children, loading = false }) {
  return (
    <section role="status" className="flex min-h-[360px] w-full items-center justify-center rounded-2xl border border-nexus-subtle bg-nexus-panel/75 px-6 text-center text-sm text-slate-400 shadow-glass backdrop-blur-xl">
      {loading ? 'Restoring your NEXUS session…' : children}
    </section>
  )
}

export default function ChatPage({ launchRequest = null, onLaunchConsumed, onNavigate, onOpenStudySession }) {
  const { isLoading, isAuthenticated, userId, isAnonymous } = useAuth()
  if (isLoading) return <ChatSessionGate loading />
  if (!isAuthenticated || !userId) {
    return <ChatSessionGate>Sign in or continue as a guest to access your private chat history and PDFs.</ChatSessionGate>
  }
  return <AuthenticatedChatPage key={userId} userId={userId} isAnonymous={isAnonymous} launchRequest={launchRequest} onLaunchConsumed={onLaunchConsumed} onNavigate={onNavigate} onOpenStudySession={onOpenStudySession} />
}

function AuthenticatedChatPage({ userId, isAnonymous, launchRequest, onLaunchConsumed, onNavigate, onOpenStudySession }) {
  const [preferences, setPreferences] = useSettingsPreferences()
  const [speakingMessageId, setSpeakingMessageId] = useState(null)
  const voiceOutputRef = useRef(null)
  if (!voiceOutputRef.current) {
    voiceOutputRef.current = createVoiceOutput({ onSpeakingChange: setSpeakingMessageId })
  }
  useEffect(() => () => voiceOutputRef.current?.stop(), [])
  const toggleSpeakMessage = (message) => {
    const output = voiceOutputRef.current
    if (speakingMessageId === message.id) output.stop()
    else output.speak(message.id, message.content)
  }
  const [launchNotice, setLaunchNotice] = useState('')
  const [modelSnapshot, setModelSnapshot] = useState(null)
  const matchingLaunchRequest = launchRequest?.ownerUserId === userId ? launchRequest : null
  const initialChatStateRef = useRef(null)
  if (initialChatStateRef.current === null) {
    const saved = loadChatState(userId)
    if ((launchRequest && !matchingLaunchRequest) || matchingLaunchRequest?.prompt && !saved) {
      const conversation = createConversation()
      initialChatStateRef.current = { conversations: [conversation], activeId: conversation.id, restored: false }
    } else if (saved) {
      const requestedId = saved.conversations.some((conversation) => conversation.id === matchingLaunchRequest?.conversationId)
        ? matchingLaunchRequest.conversationId
        : saved.activeId
      initialChatStateRef.current = { ...saved, activeId: requestedId, restored: true }
    } else {
      initialChatStateRef.current = { conversations: initialConversations, activeId: initialConversations[0]?.id ?? null, restored: false }
    }
  }
  const [conversations, setConversations] = useState(initialChatStateRef.current.conversations)
  const [activeId, setActiveId] = useState(initialChatStateRef.current.activeId)
  const [typingId, setTypingId] = useState(null)
  const [historyOpen, setHistoryOpen] = useState(false)
  const [historyRailOpen, setHistoryRailOpen] = useState(true)
  const [modelRailOpen, setModelRailOpen] = useState(false)
  const [modelDrawerOpen, setModelDrawerOpen] = useState(false)
  const historyDialogRef = useModalFocus({ active: historyOpen, onEscape: () => setHistoryOpen(false) })
  const [uploadProgress, setUploadProgress] = useState(null)
  const [uploadError, setUploadError] = useState('')
  const [guestQuota, setGuestQuota] = useState(null)
  const [quotaLoadError, setQuotaLoadError] = useState(false)
  const [quotaBusy, setQuotaBusy] = useState(false)
  const [quotaExhausted, setQuotaExhausted] = useState(false)
  const requestControllerRef = useRef(null)
  const taskConfirmationControllersRef = useRef(new Map())
  const pendingUploadsRef = useRef(new Map())
  const handledLaunchRef = useRef(null)
  const messageEndRef = useRef(null)
  const persistenceEnabledRef = useRef(initialChatStateRef.current.restored)
  const firstConversationsRef = useRef(conversations)
  const firstActiveIdRef = useRef(activeId)
  const activeConversation = conversations.find((conversation) => conversation.id === activeId)
  const messages = activeConversation?.messages ?? []
  const webSearchEnabled = activeConversation?.webSearchEnabled === true
  const isTyping = typingId === activeId
  const modelsLoading = modelSnapshot?.userId !== userId || modelSnapshot?.loading === true
  const modelRegistry = modelSnapshot?.userId === userId ? modelSnapshot.registry : null
  const configuredModels = modelRegistry?.models.filter((model) => model.configured) ?? []
  const preferredModelId = preferences.general.chatModelId
  const activeModelResolution = resolveSelectedChatModel(modelRegistry, preferredModelId)
  const preferredModelAvailable = !activeModelResolution.unavailable
  const activeModelId = activeModelResolution.selectionId
  const activeModel = activeModelResolution.model

  useEffect(() => {
    const controller = new AbortController()
    setModelSnapshot({ userId, loading: true, registry: null, error: '' })
    fetchChatModelRegistry({ signal: controller.signal }).then((registry) => {
      if (!controller.signal.aborted) setModelSnapshot({ userId, loading: false, registry, error: '' })
    }).catch((error) => {
      if (!controller.signal.aborted) setModelSnapshot({ userId, loading: false, registry: null, error: error.message })
    })
    return () => controller.abort()
  }, [userId])

  useEffect(() => {
    let current = true
    if (!isAnonymous) {
      setGuestQuota(null)
      setQuotaLoadError(false)
      setQuotaBusy(false)
      setQuotaExhausted(false)
      return () => { current = false }
    }
    const controller = new AbortController()
    fetchChatQuota({ signal: controller.signal }).then((quota) => {
      if (!current) return
      setGuestQuota(quota.isGuestLimited ? quota : null)
      setQuotaExhausted(quota.isGuestLimited && quota.remaining === 0 && quota.used >= quota.limit)
      setQuotaLoadError(false)
    }).catch(() => {
      if (current && !controller.signal.aborted) setQuotaLoadError(true)
    })
    return () => {
      current = false
      controller.abort()
    }
  }, [userId, isAnonymous])

  useEffect(() => () => {
    requestControllerRef.current?.abort()
    requestControllerRef.current = null
    taskConfirmationControllersRef.current.forEach((controller) => controller.abort())
    taskConfirmationControllersRef.current.clear()
    pendingUploadsRef.current.forEach(({ controller }) => controller.abort())
  }, [])
  useEffect(() => {
    if (conversations === firstConversationsRef.current && activeId === firstActiveIdRef.current) return
    if (persistenceEnabledRef.current) saveChatState(userId, conversations, activeId)
  }, [conversations, activeId])
  useEffect(() => {
    let cancelled = false
    const conversationsWithDocuments = conversations.filter((conversation) => conversation.documents?.length)
    if (!conversationsWithDocuments.length) return undefined

    Promise.all(conversationsWithDocuments.map(async (conversation) => [
      conversation.id,
      await loadConversationDocuments(userId, conversation.id),
    ])).then((entries) => {
      if (cancelled) return
      const storedByConversation = new Map(entries)
      setConversations((current) => current.map((conversation) => {
        const records = storedByConversation.get(conversation.id)
        if (!records) return conversation
        const byId = new Map(records.map((document) => [document.documentId, document]))
        return {
          ...conversation,
          documents: (conversation.documents ?? []).map((metadata) => {
            const stored = byId.get(metadata.documentId)
            return stored
              ? { ...metadata, extractedText: stored.extractedText, pages: stored.pages ?? [], chunks: stored.chunks ?? [], processingStatus: stored.processingStatus ?? 'ready', unavailable: false }
              : { ...metadata, unavailable: true }
          }),
        }
      }))
      if (entries.some(([conversationId, records]) => {
        const conversation = conversationsWithDocuments.find((item) => item.id === conversationId)
        return conversation?.documents.some((document) => !records.some((record) => record.documentId === document.documentId))
      })) {
        setUploadError('A saved PDF could not be restored from browser storage. Remove it and upload it again.')
      }
    }).catch(() => {
      if (cancelled) return
      setConversations((current) => current.map((conversation) => ({
        ...conversation,
        documents: (conversation.documents ?? []).map((document) => ({ ...document, unavailable: true })),
      })))
      setUploadError('Saved PDFs could not be opened. Browser document storage may be unavailable.')
    })

    return () => { cancelled = true }
  }, [])
  useEffect(() => {
    if (!historyOpen) return undefined
    const closeOnEscape = (event) => { if (event.key === 'Escape') setHistoryOpen(false) }
    window.addEventListener('keydown', closeOnEscape)
    return () => window.removeEventListener('keydown', closeOnEscape)
  }, [historyOpen])
  useEffect(() => {
    messageEndRef.current?.scrollIntoView({ behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'end' })
  }, [messages.length, isTyping, activeId])

  const cancelPendingRequest = () => {
    requestControllerRef.current?.abort()
    requestControllerRef.current = null
    setTypingId(null)
  }

  const startNewChat = () => {
    cancelPendingRequest()
    const conversation = createConversation()
    persistenceEnabledRef.current = true
    setConversations((current) => [conversation, ...current])
    setActiveId(conversation.id)
    setHistoryOpen(false)
  }

  const selectConversation = (conversationId) => {
    if (conversationId !== activeId) cancelPendingRequest()
    setActiveId(conversationId)
    setHistoryOpen(false)
  }

  const renameChat = (conversationId) => {
    const conversation = conversations.find((item) => item.id === conversationId)
    if (!conversation) return
    const nextTitle = window.prompt('Rename conversation', conversation.title)
    if (nextTitle === null || !nextTitle.trim()) return
    persistenceEnabledRef.current = true
    setConversations((current) => renameConversation(current, conversationId, nextTitle))
  }

  const deleteChat = async (conversationId) => {
    const conversation = conversations.find((item) => item.id === conversationId)
    if (!conversation || !window.confirm(`Delete "${conversation.title}"? This cannot be undone.`)) return
    persistenceEnabledRef.current = true
    if (conversationId === activeId) cancelPendingRequest()
    const pendingUpload = pendingUploadsRef.current.get(conversationId)
    pendingUpload?.controller.abort()
    if (pendingUpload?.promise) await Promise.allSettled([pendingUpload.promise])
    if (conversation.documents?.length || pendingUpload) {
      try {
        await deleteConversationDocuments(userId, conversationId)
      } catch (error) {
        setUploadError(error.message || 'Saved PDF data could not be deleted. Please try again.')
        return
      }
    }
    if (conversationId === activeId) {
      setActiveId(conversations.find((item) => item.id !== conversationId)?.id ?? null)
    }
    setConversations((current) => deleteConversation(current, conversationId))
  }

  const uploadDocument = async (file) => {
    const conversationId = activeId
    if (!conversationId || !activeConversation || pendingUploadsRef.current.size > 0) return
    setUploadError('')
    if (!file.name?.toLowerCase().endsWith('.pdf')) {
      setUploadError('Choose a PDF file to attach.')
      return
    }
    if (file.type && !['application/pdf', 'application/octet-stream'].includes(file.type)) {
      setUploadError('This file is not identified as a PDF. Choose a PDF file.')
      return
    }
    if (file.size > 10 * 1024 * 1024) {
      setUploadError('PDF uploads are limited to 10 MB.')
      return
    }
    if ((activeConversation.documents ?? []).length >= 3) {
      setUploadError('A maximum of three PDFs can be attached to one conversation.')
      return
    }

    const controller = new AbortController()
    const pending = { controller, promise: null }
    pendingUploadsRef.current.set(conversationId, pending)
    setUploadProgress({ conversationId, filename: file.name, percent: 0 })
    pending.promise = (async () => {
      try {
        const result = await uploadPdf(file, {
          signal: controller.signal,
          onProgress: (percent) => setUploadProgress({ conversationId, filename: file.name, percent }),
        })
        const document = {
          documentId: result.document_id,
          filename: result.filename,
          pageCount: result.page_count,
          characterCount: result.character_count,
          extractedText: result.extracted_text,
          pages: result.pages ?? [],
          chunks: result.chunks ?? [],
          processingStatus: result.processingStatus ?? 'ready',
          ocrPageCount: (result.pages ?? []).filter((page) => ['ocr', 'mixed'].includes(page.extractionMethod)).length,
          unavailable: false,
        }
        await saveExtractedDocument(userId, conversationId, document)
        if (controller.signal.aborted) {
          await deleteStoredDocument(userId, conversationId, document.documentId)
          return
        }
        persistenceEnabledRef.current = true
        setConversations((current) => attachDocumentToConversation(current, conversationId, document))
        setUploadError('')
      } catch (error) {
        if (!controller.signal.aborted) {
          setUploadError(error.message || 'PDF upload or browser storage failed. Please try again.')
        }
      } finally {
        if (pendingUploadsRef.current.get(conversationId) === pending) {
          pendingUploadsRef.current.delete(conversationId)
        }
        setUploadProgress((current) => current?.conversationId === conversationId ? null : current)
      }
    })()
    await pending.promise
  }

  const removeDocument = async (document) => {
    const conversationId = activeId
    if (!conversationId) return
    try {
      await deleteStoredDocument(userId, conversationId, document.documentId)
      setConversations((current) => removeDocumentFromConversation(current, conversationId, document.documentId))
      setUploadError('')
    } catch (error) {
      setUploadError(error.message || 'This PDF could not be removed from browser storage.')
    }
  }

  const toggleWebSearch = (enabled) => {
    if (!activeId) return
    persistenceEnabledRef.current = true
    setConversations((current) => current.map((conversation) => conversation.id === activeId
      ? { ...conversation, webSearchEnabled: enabled }
      : conversation))
  }

  const sendMessage = async (content, { retryOfErrorId = null } = {}) => {
    if (!activeConversation || typingId !== null || requestControllerRef.current) return
    if (modelsLoading || !activeModelId) {
      setLaunchNotice(modelSnapshot?.error || (preferredModelId && !preferredModelAvailable
        ? 'Your selected chat model is no longer configured. Choose an available model before sending.'
        : 'No configured chat model is available. Check the model selector or server configuration.'))
      return
    }
    const conversationId = activeId
    // Retry: history excludes the failed error and the already-shown user
    // message, so nothing is duplicated in context or on screen.
    const historySource = retryOfErrorId
      ? activeConversation.messages.filter((item) => item.id !== retryOfErrorId && !item.isError).slice(0, -1)
      : activeConversation.messages
    const history = getConversationContext(historySource)
    persistenceEnabledRef.current = true
    const controller = new AbortController()
    requestControllerRef.current = controller
    const now = new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
    const userMessage = { id: `message-${Date.now()}`, role: 'user', content, time: now }
    if (retryOfErrorId) {
      setConversations((current) => current.map((conversation) => conversation.id === conversationId
        ? { ...conversation, messages: conversation.messages.filter((item) => item.id !== retryOfErrorId) }
        : conversation))
    } else setConversations((current) => current.map((conversation) => conversation.id === conversationId
      ? {
          ...conversation,
          isDemo: false,
          title: !conversation.titleIsCustom && !conversation.messages.some((item) => !item.isDemo && item.role === 'user')
          ? makeConversationTitle(content)
          : conversation.title,
          updated: 'Just now',
          messages: [...conversation.messages, userMessage],
        }
      : conversation))
    setTypingId(conversationId)
    try {
      const documentContext = await getConversationDocumentContext(
        userId,
        conversationId,
        activeConversation.documents ?? [],
        undefined,
        { query: content },
      )
      if (requestControllerRef.current !== controller || controller.signal.aborted) return
      const reply = await sendChatMessage(content, {
        history,
        documentContext,
        webSearch: webSearchEnabled,
        modelId: activeModelId,
        timezone: browserTimeZone(),
        preferences: preferences.personalization,
        signal: controller.signal,
      })
      if (requestControllerRef.current !== controller || controller.signal.aborted) return
      const assistantMessage = {
        id: `message-${Date.now()}-assistant`,
        role: 'assistant',
        content: reply.response,
        sources: reply.sources,
        ...(reply.taskProposal ? { taskProposal: {
          ...reply.taskProposal,
          status: 'pending',
        } } : {}),
        ...(reply.taskEditProposal ? { taskEditProposal: {
          ...reply.taskEditProposal,
          status: 'pending',
        } } : {}),
        ...(reply.taskEditPending ? { taskEditPending: true } : {}),
        ...(reply.taskDeleteProposal ? { taskDeleteProposal: {
          ...reply.taskDeleteProposal,
          status: 'pending',
        } } : {}),
        ...(reply.taskDeletePending ? { taskDeletePending: true } : {}),
        ...(reply.actionProposal ? { actionProposal: {
          ...reply.actionProposal,
          status: 'pending',
        } } : {}),
        ...(reply.actionPending ? { actionPending: true } : {}),
        ...(reply.studyProposal ? { studyProposal: {
          ...reply.studyProposal,
          status: 'pending',
        } } : {}),
        webSearch: webSearchEnabled,
        time: new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }),
      }
      setConversations((current) => appendConversationMessage(current, conversationId, assistantMessage))
      if (isAnonymous && Number.isInteger(reply.guestMessagesRemaining)) {
        setGuestQuota((current) => current ? { ...current, used: current.limit - reply.guestMessagesRemaining, remaining: reply.guestMessagesRemaining } : current)
        setQuotaBusy(false)
      }
    } catch (error) {
      if (requestControllerRef.current !== controller || controller.signal.aborted) return
      if (error instanceof GuestChatQuotaError) {
        if (error.code === 'guest_chat_quota_exhausted') {
          setQuotaExhausted(true)
          setGuestQuota((current) => {
            const limit = error.limit ?? current?.limit ?? 10
            return { isGuestLimited: true, limit, used: limit, remaining: 0 }
          })
        } else {
          setQuotaBusy(true)
          const assistantMessage = {
            id: `message-${Date.now()}-assistant-quota-busy`,
            role: 'assistant',
            content: error.message,
            time: new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }),
            isError: true,
          }
          setConversations((current) => appendConversationMessage(current, conversationId, assistantMessage))
        }
        return
      }
      const assistantMessage = {
        id: `message-${Date.now()}-assistant-error`,
        role: 'assistant',
        content: error.message || 'NEXUS could not get a response right now. Your message is kept \u2014 tap Retry.',
        time: new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }),
        isError: true,
        errorCategory: error.category ?? 'unavailable',
        retryContent: error.retryable === false ? null : content,
      }
      setConversations((current) => appendConversationMessage(current, conversationId, assistantMessage))
    } finally {
      if (requestControllerRef.current === controller) {
        requestControllerRef.current = null
        setTypingId(null)
      }
    }
  }

  const updateTaskProposal = (conversationId, messageId, taskProposal) => {
    setConversations((current) => current.map((conversation) => conversation.id === conversationId
      ? { ...conversation, messages: conversation.messages.map((message) => message.id === messageId
        ? { ...message, taskProposal }
        : message) }
      : conversation))
  }

  const confirmTaskProposal = async (messageId) => {
    const conversationId = activeId
    const message = activeConversation?.messages.find((item) => item.id === messageId)
    const proposal = message?.taskProposal
    if (!proposal) return
    return confirmTaskProposalAction({
      messageId,
      ownerUserId: userId,
      proposal,
      controllers: taskConfirmationControllersRef.current,
      updateProposal: (nextProposal) => updateTaskProposal(conversationId, messageId, nextProposal),
      createTask: createUserTask,
      notifyTasksUpdated: notifyUserTasksUpdated,
    })
  }

  const cancelTaskProposal = (messageId) => {
    const message = activeConversation?.messages.find((item) => item.id === messageId)
    if (!message?.taskProposal) return
    cancelTaskProposalAction(
      message.taskProposal,
      (nextProposal) => updateTaskProposal(activeId, messageId, nextProposal),
    )
  }

  const updateTaskEditProposal = (conversationId, messageId, taskEditProposal) => {
    setConversations((current) => current.map((conversation) => conversation.id === conversationId
      ? { ...conversation, messages: conversation.messages.map((message) => message.id === messageId
        ? { ...message, taskEditProposal }
        : message) }
      : conversation))
  }

  const confirmTaskEditProposal = async (messageId) => {
    const conversationId = activeId
    const message = activeConversation?.messages.find((item) => item.id === messageId)
    const proposal = message?.taskEditProposal
    if (!proposal) return
    return confirmTaskEditProposalAction({
      messageId,
      ownerUserId: userId,
      proposal,
      controllers: taskConfirmationControllersRef.current,
      updateProposal: (nextProposal) => updateTaskEditProposal(conversationId, messageId, nextProposal),
      updateTask: updateUserTask,
      notifyTasksUpdated: notifyUserTasksUpdated,
    })
  }

  const cancelTaskEditProposal = (messageId) => {
    const message = activeConversation?.messages.find((item) => item.id === messageId)
    if (!message?.taskEditProposal) return
    cancelTaskProposalAction(
      message.taskEditProposal,
      (nextProposal) => updateTaskEditProposal(activeId, messageId, nextProposal),
    )
  }

  const updateTaskDeleteProposal = (conversationId, messageId, taskDeleteProposal) => {
    setConversations((current) => current.map((conversation) => conversation.id === conversationId
      ? { ...conversation, messages: conversation.messages.map((message) => message.id === messageId
        ? { ...message, taskDeleteProposal }
        : message) }
      : conversation))
  }

  const confirmTaskDeleteProposal = async (messageId) => {
    const conversationId = activeId
    const message = activeConversation?.messages.find((item) => item.id === messageId)
    const proposal = message?.taskDeleteProposal
    if (!proposal) return
    return confirmTaskDeleteProposalAction({
      messageId,
      ownerUserId: userId,
      proposal,
      controllers: taskConfirmationControllersRef.current,
      updateProposal: (nextProposal) => updateTaskDeleteProposal(conversationId, messageId, nextProposal),
      deleteTask: deleteUserTask,
      notifyTasksUpdated: notifyUserTasksUpdated,
    })
  }

  const cancelTaskDeleteProposal = (messageId) => {
    const message = activeConversation?.messages.find((item) => item.id === messageId)
    if (!message?.taskDeleteProposal) return
    cancelTaskProposalAction(
      message.taskDeleteProposal,
      (nextProposal) => updateTaskDeleteProposal(activeId, messageId, nextProposal),
    )
  }

  const updateActionProposal = (conversationId, messageId, actionProposal) => {
    setConversations((current) => current.map((conversation) => conversation.id === conversationId
      ? { ...conversation, messages: conversation.messages.map((message) => message.id === messageId
        ? { ...message, actionProposal }
        : message) }
      : conversation))
  }

  const confirmActionProposal = async (messageId) => {
    const conversationId = activeId
    const message = activeConversation?.messages.find((item) => item.id === messageId)
    const proposal = message?.actionProposal
    if (!proposal) return
    return confirmActionProposalAction({
      messageId,
      ownerUserId: userId,
      proposal,
      controllers: taskConfirmationControllersRef.current,
      updateProposal: (nextProposal) => updateActionProposal(conversationId, messageId, nextProposal),
      executeAction: executeActionProposal,
      notifyTasksUpdated: notifyUserTasksUpdated,
    })
  }

  const cancelActionProposal = (messageId) => {
    const message = activeConversation?.messages.find((item) => item.id === messageId)
    if (!message?.actionProposal) return
    cancelTaskProposalAction(
      message.actionProposal,
      (nextProposal) => updateActionProposal(activeId, messageId, nextProposal),
    )
  }

  const updateStudyProposal = (conversationId, messageId, studyProposal) => {
    setConversations((current) => current.map((conversation) => conversation.id === conversationId
      ? { ...conversation, messages: conversation.messages.map((message) => message.id === messageId
        ? { ...message, studyProposal }
        : message) }
      : conversation))
  }

  const confirmStudyProposal = async (messageId) => {
    const conversationId = activeId
    const message = activeConversation?.messages.find((item) => item.id === messageId)
    const proposal = message?.studyProposal
    if (!proposal) return
    return confirmStudyProposalAction({
      messageId,
      proposal,
      controllers: taskConfirmationControllersRef.current,
      updateProposal: (nextProposal) => updateStudyProposal(conversationId, messageId, nextProposal),
      createStudySession,
      onSessionCreated: (session) => {
        if (onOpenStudySession) onOpenStudySession(session)
        else onNavigate?.('Study Session')
      },
    })
  }

  const cancelStudyProposal = (messageId) => {
    const message = activeConversation?.messages.find((item) => item.id === messageId)
    if (!message?.studyProposal) return
    cancelTaskProposalAction(
      message.studyProposal,
      (nextProposal) => updateStudyProposal(activeId, messageId, nextProposal),
    )
  }

  const summarizeDocuments = () => {
    if (!activeConversation?.documents?.length || typingId !== null) return
    void sendMessage('Summarize the attached PDF documents. Give a concise overview and cite the source filename and page number for key points. If the retrieved passages do not support a point, say so instead of guessing.')
  }

  useEffect(() => {
    if (!launchRequest?.id || handledLaunchRef.current === launchRequest.id || modelsLoading) return
    handledLaunchRef.current = launchRequest.id
    if (launchRequest.ownerUserId !== userId) {
      setLaunchNotice('The active account changed, so the Dashboard prompt was not sent. Please submit it again.')
      onLaunchConsumed?.(launchRequest.id)
      return
    }
    if (launchRequest.conversationId && !conversations.some((conversation) => conversation.id === launchRequest.conversationId)) {
      setLaunchNotice('That saved conversation is no longer available in this account.')
      onLaunchConsumed?.(launchRequest.id)
      return
    }
    if (!activeConversation) return
    if (launchRequest.prompt) dispatchDashboardPrompt(launchRequest, sendMessage)
    onLaunchConsumed?.(launchRequest.id)
  }, [launchRequest?.id, activeConversation?.id, modelsLoading])

  const isWideViewport = () => typeof window !== 'undefined' && window.innerWidth >= 1280
  const toggleHistory = () => { if (isWideViewport()) setHistoryRailOpen((open) => !open); else setHistoryOpen((open) => !open) }
  const toggleModelPanel = () => { if (isWideViewport()) setModelRailOpen((open) => !open); else setModelDrawerOpen((open) => !open) }
  const activeProvider = modelRegistry?.providers?.find((provider) => provider.providerId === activeModel?.providerId)
  const providerStatusText = modelsLoading ? 'Loading provider status…'
    : activeProvider?.lastStatus === 'ok' ? `Last known: worked${activeProvider.lastLatencyMs != null ? ` in ${(activeProvider.lastLatencyMs / 1000).toFixed(1)}s` : ''}${activeProvider.lastFallbackUsed ? ' (via fallback)' : ''}`
    : activeProvider?.lastStatus === 'error' ? `Last known: failed (${String(activeProvider.lastCategory || 'unavailable').replaceAll('_', ' ')})`
    : 'Last known: not used yet since server start'
  const personalization = preferences.personalization ?? {}
  const renderModelPanel = (suffix) => (
    <div className="nexus-rail flex h-full min-h-0 flex-col overflow-y-auto px-3 py-3">
      <div className="flex items-center justify-between gap-2">
        <h2 className="flex items-center gap-1.5 text-xs font-semibold text-slate-300"><Cpu size={13} className="text-nexus-cyan" />Model</h2>
        {suffix === 'drawer' && <button type="button" onClick={() => setModelDrawerOpen(false)} aria-label="Close model panel" className="grid h-10 w-10 place-items-center rounded-lg text-slate-500 hover:bg-white/5 hover:text-white"><X size={16} /></button>}
      </div>
      <label htmlFor={`chat-model-${suffix}`} className="mt-3 block text-[11px] font-medium text-slate-500">Chat model</label>
      <select id={`chat-model-${suffix}`} aria-label="Chat model" value={activeModelId ?? ''} disabled={modelsLoading || !configuredModels.length} onChange={(event) => {
        const value = event.target.value
        setPreferences((current) => ({ ...current, general: { ...current.general, chatModelId: value || null } }))
        setLaunchNotice('')
      }} className="mt-1 min-h-9 w-full rounded-lg border border-nexus-subtle bg-nexus-input px-2 text-xs text-slate-200 outline-none focus:border-nexus-cyan/30 disabled:text-slate-600">
        {!activeModelId && <option value="">{modelsLoading ? 'Loading model registry…' : configuredModels.length ? 'Select a configured model' : 'No configured model available'}</option>}
        {configuredModels.map((model) => <option key={model.selectionId} value={model.selectionId}>{model.displayName} · {model.providerName}</option>)}
      </select>
      {modelsLoading && <p role="status" className="mt-2 text-xs text-slate-500">Loading models…</p>}
      {!modelsLoading && modelSnapshot?.error && <p role="alert" className="mt-2 text-xs text-rose-300">{modelSnapshot.error}</p>}
      <div className="mt-4 rounded-xl border border-nexus-subtle bg-white/[0.02] p-3">
        <p className="text-[11px] font-medium uppercase tracking-[0.14em] text-slate-500">Provider status</p>
        <p className="mt-1.5 flex items-center gap-2 text-[13px] text-slate-300"><span className={`h-2 w-2 shrink-0 rounded-full ${activeProvider?.lastStatus === 'ok' ? 'bg-emerald-400' : activeProvider?.lastStatus === 'error' ? 'bg-rose-400' : 'bg-slate-600'}`} />{activeModel ? `${activeModel.providerName} · ${providerStatusText}` : 'No model selected'}</p>
        <p className="mt-1 text-[11px] leading-4 text-slate-600">Configured on the server. Status comes from real requests, not a live probe. If a provider fails, NEXUS falls back automatically.</p>
      </div>
      <div className="mt-3 rounded-xl border border-nexus-subtle bg-white/[0.02] p-3">
        <p className="text-[11px] font-medium uppercase tracking-[0.14em] text-slate-500">Personalization</p>
        <dl className="mt-2 space-y-1.5 text-[13px]">
          <div className="flex justify-between gap-3"><dt className="text-slate-500">Style</dt><dd className="capitalize text-slate-200">{personalization.responseStyle ?? 'balanced'}</dd></div>
          <div className="flex justify-between gap-3"><dt className="text-slate-500">Language</dt><dd className="capitalize text-slate-200">{personalization.language ?? 'english'}</dd></div>
          <div className="flex justify-between gap-3"><dt className="text-slate-500">Focus hours</dt><dd className="text-slate-200">{String(personalization.focusStartHour ?? 7).padStart(2, '0')}:00–{String(personalization.focusEndHour ?? 10).padStart(2, '0')}:00</dd></div>
          <div className="flex justify-between gap-3"><dt className="text-slate-500">Voice</dt><dd className="text-slate-200">{preferences.voice?.inputEnabled !== false ? 'Input on' : 'Input off'} · {preferences.voice?.outputEnabled !== false ? 'Listen on' : 'Listen off'}</dd></div>
        </dl>
        <p className="mt-2 text-[11px] leading-4 text-slate-600">Change these in Settings → Personalization.</p>
      </div>
      <p className="mt-auto pt-4 text-[11px] leading-4 text-slate-600">Nothing executes without your confirmation. Task and memory changes always show a preview first.</p>
    </div>
  )

  return (
    <section className="relative flex h-full min-h-0 w-full min-w-0 overflow-hidden">
      {historyRailOpen && <div className="nexus-rail-desktop hidden w-[260px] shrink-0 border-r border-nexus-subtle bg-nexus-sidebar xl:block">
        <ChatHistoryPanel conversations={conversations} activeId={activeId} onSelect={selectConversation} onNewChat={startNewChat} onRename={renameChat} onDelete={deleteChat} />
      </div>}

      <div className="flex min-w-0 flex-1 flex-col overflow-hidden bg-nexus-background">
        <header className="flex h-12 shrink-0 items-center justify-between gap-2 border-b border-nexus-subtle px-3 sm:px-4">
          <div className="flex min-w-0 items-center gap-2.5">
            <button type="button" onClick={toggleHistory} aria-expanded={historyRailOpen || historyOpen} aria-label="Toggle chat history" title="Chat history" className="grid h-10 w-10 shrink-0 place-items-center rounded-lg text-slate-500 transition hover:bg-white/[0.05] hover:text-white"><PanelLeft size={17} /></button>
            <div className="grid h-7 w-7 shrink-0 place-items-center rounded-lg border border-nexus-cyan/15 bg-nexus-cyan/[0.07] text-nexus-cyan"><Sparkles size={13} /></div>
            <div className="min-w-0"><h1 className="truncate text-sm font-medium text-slate-100">{activeConversation?.title ?? 'New conversation'}</h1><p className="mt-0.5 truncate text-[11px] text-slate-500">NEXUS assistant · {activeModel ? `${activeModel.displayName} (${activeModel.providerName})` : 'model unavailable'}</p></div>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <span className="hidden items-center gap-1.5 rounded-full border border-emerald-400/10 bg-emerald-400/[0.04] px-2 py-1 text-[10px] text-emerald-300/80 md:flex"><span className="h-1.5 w-1.5 rounded-full bg-emerald-400" />Ready</span>
            <button type="button" onClick={toggleModelPanel} aria-expanded={modelRailOpen || modelDrawerOpen} aria-label="Toggle model panel" title="Model and personalization" className="flex min-h-10 items-center gap-2 rounded-lg border border-nexus-subtle px-2.5 text-xs text-slate-400 transition hover:bg-white/[0.05] hover:text-white"><PanelRight size={16} /><span className="hidden max-w-36 truncate sm:inline">{activeModel?.displayName ?? 'Model'}</span></button>
          </div>
        </header>


        {launchNotice && <p role="alert" className="border-b border-amber-300/10 bg-amber-300/[0.035] px-4 py-2 text-center text-xs text-amber-200/80">{launchNotice}</p>}

        <div className="min-h-0 flex-1 nexus-chat-scroll overflow-y-auto px-4 sm:px-6">
          <AnimatePresence mode="wait" initial={false}>
            <motion.div key={activeId} initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} transition={{ duration: 0.14 }} className={`nexus-chat-column flex flex-col gap-8 ${messages.length ? 'py-6 sm:py-8' : 'h-full'}`}>
              {messages.length === 0 ? (
                <ChatEmptyState onSuggest={sendMessage} />
              ) : (
                <>
                  {messages.map((message) => <ChatMessage
                    key={message.id}
                    message={message}
                    onConfirmTask={confirmTaskProposal}
                    onCancelTask={cancelTaskProposal}
                    onConfirmTaskEdit={confirmTaskEditProposal}
                    onCancelTaskEdit={cancelTaskEditProposal}
                    onConfirmTaskDelete={confirmTaskDeleteProposal}
                    onCancelTaskDelete={cancelTaskDeleteProposal}
                    onConfirmAction={confirmActionProposal}
                    onCancelAction={cancelActionProposal}
                    onConfirmStudy={confirmStudyProposal}
                    onCancelStudy={cancelStudyProposal}
                    onOpenStudy={() => onNavigate?.('Study Session')}
                    voiceOutputEnabled={preferences.voice?.outputEnabled !== false}
                    isSpeaking={speakingMessageId === message.id}
                    onToggleSpeak={toggleSpeakMessage}
                    onRetry={(message) => message.retryContent && sendMessage(message.retryContent, { retryOfErrorId: message.id })}
                  />)}
                  {isTyping && <ChatTypingIndicator />}
                </>
              )}
              <div ref={messageEndRef} />
            </motion.div>
          </AnimatePresence>
        </div>

        <div className="shrink-0 bg-nexus-background px-3 pb-[max(0.625rem,env(safe-area-inset-bottom))] pt-1.5 sm:px-5 sm:pb-3">
          <div className="nexus-chat-column">
            {isAnonymous && guestQuota && !quotaExhausted && <p role="status" className="mb-2 text-center text-[10px] text-slate-500">{guestQuota.remaining} of {guestQuota.limit} guest messages remaining</p>}
            {isAnonymous && quotaLoadError && <p role="status" className="mb-2 text-center text-[10px] text-slate-500">Guest message availability could not be loaded. Chat remains available.</p>}
            {isAnonymous && quotaBusy && !quotaExhausted && <p role="status" className="mb-2 text-center text-[10px] text-amber-200/80">All available guest message slots are processing. Please try again shortly.</p>}
            {isAnonymous && quotaExhausted
              ? <GuestChatQuotaGate limit={guestQuota?.limit ?? 10} onNavigate={onNavigate} />
              : <ChatComposer onSend={sendMessage} onSummarize={summarizeDocuments} disabled={typingId !== null || !activeConversation || modelsLoading || !activeModelId} uploading={Boolean(uploadProgress)} enterToSend={preferences.general.enterToSend} documents={activeConversation?.documents ?? []} uploadProgress={uploadProgress?.conversationId === activeId ? uploadProgress : null} uploadError={uploadError} onUpload={uploadDocument} onRemoveDocument={removeDocument} webSearchEnabled={webSearchEnabled} onToggleWebSearch={toggleWebSearch} voiceInputEnabled={preferences.voice?.inputEnabled !== false} />}
            <p className="mt-1.5 text-center text-[10px] leading-4 text-slate-600">AI responses can be inaccurate.</p>
          </div>
        </div>
      </div>

      {modelRailOpen && <aside aria-label="Model and personalization" className="nexus-rail-desktop hidden w-[232px] shrink-0 border-l border-nexus-subtle bg-nexus-sidebar xl:block">
        {renderModelPanel('rail')}
      </aside>}

      {typeof document !== 'undefined' && createPortal(
      <AnimatePresence>
        {historyOpen && <>
          <motion.div aria-hidden="true" data-modal-backdrop className="fixed inset-x-0 bottom-0 top-12 z-40 bg-black/60 xl:hidden" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} onClick={() => setHistoryOpen(false)} />
          <motion.div ref={historyDialogRef} role="dialog" aria-modal="true" aria-label="Chat history" tabIndex={-1} initial={{ x: -290 }} animate={{ x: 0 }} exit={{ x: -290 }} transition={{ type: 'spring', stiffness: 320, damping: 34 }} className="fixed bottom-0 left-0 top-12 z-50 w-[min(290px,calc(100vw-2rem))] border-r border-nexus-subtle bg-nexus-sidebar pb-[env(safe-area-inset-bottom)] shadow-2xl md:left-[var(--nexus-sidebar-width,0px)] xl:hidden">
            <ChatHistoryPanel mobile conversations={conversations} activeId={activeId} onSelect={selectConversation} onNewChat={startNewChat} onClose={() => setHistoryOpen(false)} onRename={renameChat} onDelete={deleteChat} />
          </motion.div>
        </>}
        {modelDrawerOpen && <>
          <motion.div aria-hidden="true" data-modal-backdrop className="fixed inset-x-0 bottom-0 top-12 z-40 bg-black/60 xl:hidden" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} onClick={() => setModelDrawerOpen(false)} />
          <motion.aside role="dialog" aria-modal="true" aria-label="Model and personalization" initial={{ x: 300 }} animate={{ x: 0 }} exit={{ x: 300 }} transition={{ type: 'spring', stiffness: 320, damping: 34 }} className="fixed bottom-0 right-0 top-12 z-50 w-[min(300px,calc(100vw-2rem))] border-l border-nexus-subtle bg-nexus-sidebar pb-[env(safe-area-inset-bottom)] shadow-2xl xl:hidden">
            {renderModelPanel('drawer')}
          </motion.aside>
        </>}
      </AnimatePresence>,
      // Portal to the app root: the page-transition motion.div ancestor has a
      // transform, which makes it the containing block for fixed descendants
      // and pushed the history drawer mostly off-screen. The app root also
      // carries --nexus-sidebar-width for the drawer offset.
      typeof document !== 'undefined' ? document.querySelector('.nexus-app') ?? document.body : null)}
    </section>
  )
}
