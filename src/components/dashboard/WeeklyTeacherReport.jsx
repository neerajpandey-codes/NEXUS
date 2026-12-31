import { useEffect, useRef, useState } from 'react'
import { CalendarCheck2, Flame, GraduationCap, Lightbulb, LoaderCircle, Target, TrendingUp } from 'lucide-react'
import { fetchWeeklyStudySummary } from '../../lib/api.js'
import { browserTimeZone } from '../../lib/personalWorkspace.js'
import { formatStudiedTime, trendBarPercent, weeklyHeadline } from '../../lib/studySession.js'

// Phase C2: "Today with your teacher" — last-7-days report on the
// dashboard. Deterministic summary loads first (fast, never empty);
// AI tips are fetched after and only replace the deterministic tips
// when they actually arrive, so a slow provider never blocks the card.
export default function WeeklyTeacherReport({ userId, authLoading, onNavigate }) {
  const [snapshot, setSnapshot] = useState(null)
  const ownerRef = useRef(userId)
  ownerRef.current = userId

  useEffect(() => {
    if (authLoading || !userId) { setSnapshot(null); return undefined }
    const controller = new AbortController()
    const owner = userId
    setSnapshot({ userId: owner, status: 'loading', summary: null })
    fetchWeeklyStudySummary({ timezone: browserTimeZone(), signal: controller.signal })
      .then((summary) => {
        if (controller.signal.aborted || ownerRef.current !== owner) return
        setSnapshot({ userId: owner, status: 'ready', summary })
        if (summary.completedSessions > 0) {
          fetchWeeklyStudySummary({
            timezone: browserTimeZone(), includeAiTips: true, signal: controller.signal,
          }).then((withTips) => {
            if (controller.signal.aborted || ownerRef.current !== owner) return
            if (withTips.tipsSource === 'ai') {
              setSnapshot((current) => current?.userId === owner
                ? { ...current, summary: { ...current.summary, tips: withTips.tips, tipsSource: 'ai' } }
                : current)
            }
          }).catch(() => { /* deterministic tips stay */ })
        }
      })
      .catch(() => {
        if (!controller.signal.aborted && ownerRef.current === owner) {
          setSnapshot({ userId: owner, status: 'error', summary: null })
        }
      })
    return () => controller.abort()
  }, [authLoading, userId])

  if (!authLoading && !userId) return null
  const summary = snapshot?.userId === userId && snapshot.status === 'ready' ? snapshot.summary : null
  const maxStudied = summary ? Math.max(0, ...summary.trend.map((day) => day.studiedSeconds)) : 0

  return (
    <section aria-labelledby="weekly-teacher-heading" className="mx-auto mt-5 w-full max-w-6xl rounded-2xl border border-nexus-cyan/25 bg-nexus-panel/75 p-4 shadow-glass backdrop-blur-xl sm:p-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <p className="flex items-center gap-1.5 text-[9px] font-medium uppercase tracking-[0.18em] text-nexus-cyan/75">
            <GraduationCap size={13} aria-hidden="true" />Today with your teacher
          </p>
          <h3 id="weekly-teacher-heading" className="mt-1 text-sm font-semibold text-white sm:text-base">
            Your last 7 days
          </h3>
          <p className="mt-1 text-xs text-slate-400">
            {summary ? weeklyHeadline(summary) : 'Your weekly study report, weak points and next step.'}
          </p>
        </div>
        <button
          type="button"
          onClick={() => onNavigate?.('Study Session')}
          className="nexus-primary-button inline-flex min-h-10 items-center gap-2 rounded-lg px-4 text-xs"
        >
          <Target size={14} aria-hidden="true" />
          {summary?.suggestedNextTopic ? 'Start next session' : 'Start a study session'}
        </button>
      </div>

      {(authLoading || snapshot?.status === 'loading') && (
        <p role="status" className="mt-4 inline-flex items-center gap-2 text-xs text-slate-500">
          <LoaderCircle size={13} className="animate-spin" aria-hidden="true" />Loading your weekly report…
        </p>
      )}
      {snapshot?.status === 'error' && (
        <p role="alert" className="mt-4 text-xs text-slate-400">
          Your weekly report could not be loaded right now. Your sessions are saved — refresh in a moment.
        </p>
      )}

      {summary && !summary.hasData && (
        <div className="mt-4 rounded-xl border border-dashed border-nexus-subtle px-4 py-4">
          <p className="text-xs leading-5 text-slate-400">
            No study session this week yet. Pick one topic, study for 5 minutes, take the quiz —
            this card will then show your score trend, weak points and what to fix next.
          </p>
        </div>
      )}

      {summary?.hasData && (
        <>
          <div className="mt-4 grid grid-cols-2 gap-3 lg:grid-cols-4">
            <div className="rounded-xl border border-nexus-subtle bg-nexus-elevated/60 p-3">
              <p className="text-[10px] uppercase tracking-[0.14em] text-slate-500">Studied</p>
              <p className="mt-1 text-lg font-semibold text-white">{formatStudiedTime(summary.totalStudiedSeconds)}</p>
              <p className="text-[11px] text-slate-500">{summary.completedSessions} of {summary.totalSessions} sessions completed</p>
            </div>
            <div className="rounded-xl border border-nexus-subtle bg-nexus-elevated/60 p-3">
              <p className="text-[10px] uppercase tracking-[0.14em] text-slate-500">Average score</p>
              <p className="mt-1 text-lg font-semibold text-nexus-cyan">
                {summary.averageScore != null ? `${summary.averageScore}/5` : '—'}
              </p>
              <p className="text-[11px] text-slate-500">{summary.averagePercent != null ? `${summary.averagePercent}% correct` : 'Finish a quiz to see it'}</p>
            </div>
            <div className="rounded-xl border border-nexus-subtle bg-nexus-elevated/60 p-3">
              <p className="flex items-center gap-1 text-[10px] uppercase tracking-[0.14em] text-slate-500">
                <Flame size={11} aria-hidden="true" />Streak
              </p>
              <p className="mt-1 text-lg font-semibold text-white">{summary.streakDays} {summary.streakDays === 1 ? 'day' : 'days'}</p>
              <p className="text-[11px] text-slate-500">in a row</p>
            </div>
            <div className="rounded-xl border border-nexus-subtle bg-nexus-elevated/60 p-3">
              <p className="flex items-center gap-1 text-[10px] uppercase tracking-[0.14em] text-slate-500">
                <CalendarCheck2 size={11} aria-hidden="true" />Revision
              </p>
              <p className="mt-1 text-lg font-semibold text-white">
                {summary.revisionDueTodayCount} due today
              </p>
              <p className="text-[11px] text-slate-500">
                {summary.revisionOverdueCount ? `${summary.revisionOverdueCount} overdue` : 'nothing overdue'}
              </p>
            </div>
          </div>

          <div className="mt-4 grid gap-3 lg:grid-cols-3">
            <div className="rounded-xl border border-nexus-subtle bg-nexus-elevated/40 p-3">
              <h4 className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-[0.14em] text-slate-400">
                <TrendingUp size={12} aria-hidden="true" />Daily trend
              </h4>
              <div className="mt-3 flex h-20 items-end gap-1.5" role="img" aria-label="Studied time per day this week">
                {summary.trend.map((day) => (
                  <div key={day.date} className="flex flex-1 flex-col items-center gap-1">
                    <div className="flex h-14 w-full items-end rounded bg-white/[0.03]">
                      <div
                        className="w-full rounded bg-nexus-cyan/70"
                        style={{ height: `${Math.max(day.studiedSeconds ? 8 : 0, trendBarPercent(day, maxStudied))}%` }}
                        title={`${day.date}: ${formatStudiedTime(day.studiedSeconds)}${day.averageScore != null ? `, avg ${day.averageScore}/5` : ''}`}
                      />
                    </div>
                    <span className="text-[9px] text-slate-500">
                      {new Date(`${day.date}T00:00:00`).toLocaleDateString(undefined, { weekday: 'narrow' })}
                    </span>
                  </div>
                ))}
              </div>
            </div>

            <div className="rounded-xl border border-rose-300/20 bg-rose-400/[0.04] p-3">
              <h4 className="text-[11px] font-semibold uppercase tracking-[0.14em] text-rose-200">Weak points</h4>
              {summary.weakTopics.length ? (
                <p className="mt-2 flex flex-wrap gap-1.5">
                  {summary.weakTopics.map((item) => (
                    <span key={item.topic} className="rounded-full border border-rose-300/30 bg-rose-400/10 px-2.5 py-1 text-xs font-medium text-rose-100">
                      {item.topic}{item.count > 1 ? ` ×${item.count}` : ''}
                    </span>
                  ))}
                </p>
              ) : <p className="mt-2 text-xs text-emerald-200">None this week — clean run.</p>}
              {summary.strongTopics.length > 0 && (
                <>
                  <h4 className="mt-3 text-[11px] font-semibold uppercase tracking-[0.14em] text-emerald-200">Strong</h4>
                  <p className="mt-2 flex flex-wrap gap-1.5">
                    {summary.strongTopics.map((item) => (
                      <span key={item.topic} className="rounded-full border border-emerald-300/25 bg-emerald-400/10 px-2.5 py-1 text-xs font-medium text-emerald-100">
                        {item.topic}
                      </span>
                    ))}
                  </p>
                </>
              )}
              {summary.unfinishedTopic && (
                <p className="mt-3 text-[11px] leading-4 text-slate-400">
                  Unfinished: <span className="text-slate-200">{summary.unfinishedTopic}</span> — open Study Session to continue or remove it.
                </p>
              )}
            </div>

            <div className="rounded-xl border border-nexus-cyan/25 bg-nexus-cyan/[0.05] p-3">
              <h4 className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-[0.14em] text-nexus-cyan">
                <Lightbulb size={12} aria-hidden="true" />Teacher tips
              </h4>
              <ul className="mt-2 list-disc space-y-1.5 pl-4 text-xs leading-5 text-slate-300">
                {summary.tips.map((tip) => <li key={tip}>{tip}</li>)}
              </ul>
              {summary.suggestedNextTopic && (
                <p className="mt-3 text-[11px] text-slate-400">
                  Suggested next: <span className="font-medium text-slate-200">{summary.suggestedNextTopic}</span>
                </p>
              )}
            </div>
          </div>

          {summary.revisionTasks.length > 0 && (
            <ul className="mt-3 space-y-1 text-xs text-slate-400">
              {summary.revisionTasks.map((task) => (
                <li key={task.id} className="flex flex-wrap gap-x-2">
                  <span className={task.state === 'overdue' ? 'font-medium text-rose-300' : task.state === 'due_today' ? 'font-medium text-nexus-cyan' : 'text-slate-500'}>
                    {task.state === 'overdue' ? 'Overdue' : task.state === 'due_today' ? 'Due today' : 'Upcoming'}
                  </span>
                  <span className="text-slate-300">{task.title}</span>
                </li>
              ))}
            </ul>
          )}
        </>
      )}
    </section>
  )
}
