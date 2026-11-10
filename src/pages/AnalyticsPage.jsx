import { useEffect, useMemo, useState } from 'react'
import { FileText, Image as ImageIcon, MessageSquareText, MessagesSquare } from 'lucide-react'
import GlassCard from '../components/ui/GlassCard.jsx'
import AnalyticsMetricCard from '../components/analytics/AnalyticsMetricCard.jsx'
import UsageChart from '../components/analytics/UsageChart.jsx'
import { useAuth } from '../context/AuthContext.js'
import { getImageActivityTrend, loadUserAnalytics, summarizeChatHistory } from '../lib/analyticsData.js'

const metricIcons = [MessagesSquare, MessageSquareText, ImageIcon, FileText]
const blankData = { chatState: null, chatError: null, documentCount: null, documentError: null, imageAnalytics: null, imageError: null }

function countRealMessages(conversation) {
  return Array.isArray(conversation?.messages)
    ? conversation.messages.filter((message) => message && message.isDemo !== true && message.isError !== true
      && ['user', 'assistant'].includes(message.role) && typeof message.content === 'string' && message.content.trim()).length
    : 0
}

function RecentActivity({ data, loading, authenticated }) {
  if (loading) {
    return <GlassCard className="p-5"><h3 className="text-sm font-medium text-white">Recent activity</h3><p role="status" className="mt-3 text-xs text-slate-500">Loading your saved activity…</p></GlassCard>
  }
  if (!authenticated) {
    return <GlassCard className="p-5"><h3 className="text-sm font-medium text-white">Recent activity</h3><p className="mt-3 text-xs text-slate-500">Sign in or continue as a guest to view your activity.</p></GlassCard>
  }

  const chatSummary = summarizeChatHistory(data.chatState)
  const recentConversations = chatSummary.conversations.slice(0, 5)
  const recentImages = data.imageAnalytics?.recentImages ?? []

  return <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
    <GlassCard className="p-4 sm:p-5">
      <div><h3 className="text-sm font-medium text-white">Recent conversations</h3><p className="mt-1 text-[10px] text-slate-500">Browser-local history · stored order only; exact dates are unavailable</p></div>
      {data.chatError ? <p role="alert" className="mt-4 text-xs text-rose-300">{data.chatError}</p>
        : recentConversations.length ? <ul className="mt-4 space-y-3">{recentConversations.map((conversation) => <li key={conversation.id} className="flex items-start justify-between gap-3 border-b border-white/[0.05] pb-3 last:border-0 last:pb-0"><div className="min-w-0"><p className="truncate text-xs text-slate-200">{conversation.title || 'New conversation'}</p><p className="mt-1 text-[9px] text-slate-600">{countRealMessages(conversation)} saved messages · date unavailable</p></div><MessagesSquare size={14} className="mt-0.5 shrink-0 text-nexus-cyan/70" /></li>)}</ul>
          : <p className="mt-4 text-xs text-slate-500">No saved conversations yet.</p>}
    </GlassCard>
    <GlassCard className="p-4 sm:p-5">
      <div><h3 className="text-sm font-medium text-white">Recent image generations</h3><p className="mt-1 text-[10px] text-slate-500">Server-side, owner-scoped image history</p></div>
      {data.imageError ? <p role="alert" className="mt-4 text-xs text-rose-300">{data.imageError}</p>
        : recentImages.length ? <ul className="mt-4 space-y-3">{recentImages.map((image) => <li key={image.imageId} className="flex items-start justify-between gap-3 border-b border-white/[0.05] pb-3 last:border-0 last:pb-0"><div className="min-w-0"><p className="line-clamp-2 text-xs text-slate-200">{image.prompt}</p><p className="mt-1 text-[9px] text-slate-600">{new Date(image.createdAt).toLocaleString()}</p></div><ImageIcon size={14} className="mt-0.5 shrink-0 text-nexus-purple" /></li>)}</ul>
          : <p className="mt-4 text-xs text-slate-500">{data.imageAnalytics?.total ? 'No dated generations in the recent 90-day window.' : 'No saved image generations yet.'}</p>}
    </GlassCard>
  </div>
}

export default function AnalyticsPage() {
  const { isLoading: authLoading, isAuthenticated, userId } = useAuth()
  const [rangeDays, setRangeDays] = useState(7)
  const [snapshot, setSnapshot] = useState(null)

  useEffect(() => {
    if (authLoading) return undefined
    if (!isAuthenticated || !userId) {
      setSnapshot(null)
      return undefined
    }

    const controller = new AbortController()
    setSnapshot({ userId, loading: true, data: blankData })
    loadUserAnalytics(userId, { signal: controller.signal })
      .then((data) => {
        if (!controller.signal.aborted) setSnapshot({ userId, loading: false, data })
      })
      .catch(() => {
        if (!controller.signal.aborted) setSnapshot({ userId, loading: false, data: blankData })
      })
    return () => controller.abort()
  }, [authLoading, isAuthenticated, userId])

  const belongsToCurrentUser = Boolean(userId && snapshot?.userId === userId)
  const loading = authLoading || (isAuthenticated && Boolean(userId) && (!belongsToCurrentUser || snapshot.loading))
  const data = belongsToCurrentUser && !loading ? snapshot.data : blankData
  const authenticated = Boolean(isAuthenticated && userId)
  const chatSummary = useMemo(() => summarizeChatHistory(data.chatState), [data.chatState])
  const trend = useMemo(() => getImageActivityTrend(data.imageAnalytics?.trendImages ?? [], rangeDays), [data.imageAnalytics, rangeDays])

  const metrics = [
    { label: 'Total conversations', value: authLoading || loading ? 'Loading…' : !authenticated ? '—' : data.chatError ? 'Unavailable' : chatSummary.conversationCount, note: 'Browser-local, user-scoped chat history', icon: metricIcons[0] },
    { label: 'Total chat messages', value: authLoading || loading ? 'Loading…' : !authenticated ? '—' : data.chatError ? 'Unavailable' : chatSummary.messageCount, note: 'Saved user and successful assistant messages', icon: metricIcons[1] },
    { label: 'Image generations', value: authLoading || loading ? 'Loading…' : !authenticated ? '—' : data.imageError ? 'Unavailable' : data.imageAnalytics?.total ?? 0, note: 'Server-side image history for this account', icon: metricIcons[2] },
    { label: 'PDF documents stored', value: authLoading || loading ? 'Loading…' : !authenticated ? '—' : data.documentError ? 'Unavailable' : data.documentCount ?? 0, note: 'Browser IndexedDB records for this account', icon: metricIcons[3] },
  ]

  return (
    <div className="mx-auto w-full max-w-6xl pb-10">
      <div className="mb-6 flex flex-col justify-between gap-4 sm:flex-row sm:items-end"><div><p className="text-[10px] font-medium uppercase tracking-[0.2em] text-nexus-cyan/70">Workspace intelligence</p><h1 className="mt-2 text-2xl font-semibold tracking-tight text-white">Analytics</h1><p className="mt-2 text-xs text-nexus-muted">Real counts from your saved chat, PDF, and image history.</p></div><div className="flex items-center gap-2 self-start rounded-lg border border-white/[0.07] bg-white/[0.025] px-3 py-2 text-[9px] text-slate-500 sm:self-auto"><span className={`h-1.5 w-1.5 rounded-full ${authenticated ? 'bg-cyan-400' : 'bg-slate-600'}`} />{authLoading ? 'Restoring session…' : authenticated ? 'Personal data · sources shown per metric' : 'Sign in required for personal metrics'}</div></div>
      <div className="grid grid-cols-2 gap-3 xl:grid-cols-4">{metrics.map((item, index) => <AnalyticsMetricCard key={item.label} item={item} index={index} />)}</div>
      <div className="mt-4"><UsageChart rangeDays={rangeDays} onRangeChange={setRangeDays} trend={trend} loading={loading} error={data.imageError} authenticated={authenticated} /></div>
      <div className="mt-4"><RecentActivity data={data} loading={loading} authenticated={authenticated} /></div>
      <p className="mt-4 text-[9px] leading-4 text-slate-600">Chat and PDF metrics come from this browser. Image totals and timestamps come from authenticated server history. Token usage, costs, latency, provider share, and request reliability are unavailable.</p>
    </div>
  )
}
