import { useEffect, useMemo, useState } from 'react'
import { FileText, MessageSquareText, MessagesSquare } from 'lucide-react'
import { motion } from 'framer-motion'
import { getRecentUserPrompts } from '../../lib/dashboardWorkspace.js'
import { loadUserAnalytics, summarizeChatHistory } from '../../lib/analyticsData.js'
import { fadeUp, staggerChildren } from '../../lib/motion.js'
import ModelStatusCard from './ModelStatusCard.jsx'
import RecentPrompts from './RecentPrompts.jsx'
import StatCard from './StatCard.jsx'

const metricIcons = [MessagesSquare, MessageSquareText, FileText]
const emptyData = { chatState: null, chatError: null, documentCount: null, documentError: null, imageAnalytics: null, imageError: null }

export default function DashboardOverview({ userId, authLoading, onNavigate, onOpenConversation }) {
  const [snapshot, setSnapshot] = useState(null)
  
  useEffect(() => {
    if (authLoading) return undefined
    if (!userId) {
      setSnapshot(null)
      return undefined
    }
    const controller = new AbortController()
    setSnapshot({ userId, loading: true, data: emptyData })
    loadUserAnalytics(userId, { signal: controller.signal }).then((data) => {
      if (!controller.signal.aborted) setSnapshot({ userId, loading: false, data })
    }).catch(() => {
      if (!controller.signal.aborted) setSnapshot({ userId, loading: false, data: emptyData })
    })
    return () => controller.abort()
  }, [authLoading, userId])

  const belongsToUser = Boolean(userId && snapshot?.userId === userId)
  const loading = authLoading || Boolean(userId && (!belongsToUser || snapshot.loading))
  const data = belongsToUser && !loading ? snapshot.data : emptyData
  const summary = useMemo(() => summarizeChatHistory(data.chatState), [data.chatState])
  const metrics = [
    { label: 'Total conversations', value: loading ? 'Loading…' : !userId ? '—' : data.chatError ? 'Unavailable' : summary.conversationCount, detail: 'browser-local successful history', tone: 'purple' },
    { label: 'Successful chat messages', value: loading ? 'Loading…' : !userId ? '—' : data.chatError ? 'Unavailable' : summary.messageCount, detail: 'completed user and assistant turns', tone: 'cyan' },
    { label: 'PDF documents stored', value: loading ? 'Loading…' : !userId ? '—' : data.documentError ? 'Unavailable' : data.documentCount ?? 0, detail: 'browser-local IndexedDB records', tone: 'green' },
  ].map((item, index) => ({ ...item, icon: metricIcons[index] }))
  const recentPrompts = getRecentUserPrompts(data.chatState)

  return (
    <div className="mx-auto w-full max-w-6xl pb-10">
      <motion.div initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.35 }} className="mb-4 flex items-end justify-between gap-3 px-0.5">
        <div><p className="text-[10px] font-medium uppercase tracking-[0.2em] text-nexus-cyan/70">Workspace insights</p><h2 className="mt-1.5 text-base font-medium text-white sm:text-lg">Your activity at a glance</h2></div>
        <span className="hidden text-[10px] text-slate-600 sm:block">Same user-scoped sources as Analytics</span>
      </motion.div>
      <div className="grid grid-cols-2 gap-3 sm:gap-4 xl:grid-cols-3">
        {metrics.map((stat, index) => <StatCard key={stat.label} stat={stat} index={index} />)}
      </div>
      <motion.div initial="hidden" animate="visible" variants={staggerChildren} className="mt-4">
        <motion.div variants={fadeUp}>
          <RecentPrompts prompts={recentPrompts} loading={loading} hasUser={Boolean(userId)} error={data.chatError} onNavigate={onNavigate} onOpenConversation={onOpenConversation} />
        </motion.div>
      </motion.div>
      <motion.div initial="hidden" animate="visible" variants={staggerChildren} className="mt-4">
        <motion.div variants={fadeUp}><ModelStatusCard onNavigate={onNavigate} authenticated={Boolean(userId)} authLoading={authLoading} /></motion.div>
      </motion.div>
      <p className="mt-3 px-1 text-[9px] leading-4 text-slate-600">Chat counts are browser-local. PDF counts are browser IndexedDB data.</p>
    </div>
  )
}
