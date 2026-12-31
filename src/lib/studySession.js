// Pure helpers for AI Study Sessions (Phase B): topic validation, timer
// maths and report wording. Kept separate from the page so they are unit
// tested without a browser.

// 5 minutes is the quick-revision / first-try option (owner decision
// 2026-12-31); backend validation already allows 5-180 minutes.
export const STUDY_DURATIONS = [5, 15, 25, 45, 60]

const VAGUE_TOPICS = new Set([
  'study', 'studying', 'padhai', 'padhna', 'something', 'anything',
  'kuch', 'kuch bhi', 'help', 'topic', 'exam', 'test', 'quiz',
  'revision', 'homework', 'assignment', 'learn', 'learning',
])

export function normalizeStudyTopic(value) {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().replace(/^[ .,-]+|[ .,-]+$/g, '') : ''
}

export function validateStudyTopic(value, { hasTask = false } = {}) {
  const topic = normalizeStudyTopic(value)
  if (!topic && hasTask) return { valid: true, value: '' }
  if (topic.length < 3 || !/[a-z0-9]/i.test(topic) || VAGUE_TOPICS.has(topic.toLowerCase())) {
    return {
      valid: false,
      error: 'What exactly do you want to study? Add the subject and chapter, for example: Physics chapter 5, Laws of Motion.',
    }
  }
  if (topic.length > 200) return { valid: false, error: 'Keep the topic under 200 characters.' }
  return { valid: true, value: topic }
}

export function formatCountdown(totalSeconds) {
  const safe = Math.max(0, Math.floor(Number(totalSeconds) || 0))
  const minutes = Math.floor(safe / 60)
  const seconds = safe % 60
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`
}

export function formatStudiedTime(totalSeconds) {
  const safe = Math.max(0, Math.floor(Number(totalSeconds) || 0))
  if (safe < 60) return `${safe} seconds`
  const minutes = Math.round(safe / 60)
  return minutes === 1 ? '1 minute' : `${minutes} minutes`
}

// Remaining time is derived from the server-stored endsAt so a refresh or
// accidental navigation does not lose the session. It is clamped to the
// chosen duration: clock skew between server and client must never show
// more than the session length (live test showed 16:48 on a 15:00 timer).
export function remainingSeconds(session, nowMs = Date.now()) {
  if (!session) return 0
  const cap = Math.max(0, (session.durationMinutes ?? 0) * 60)
  const clamp = (value) => Math.max(0, Math.min(cap, value))
  if (session.status === 'paused') return clamp(session.remainingSeconds ?? 0)
  if (session.status === 'studying' && session.endsAt) {
    return clamp(Math.round((Date.parse(session.endsAt) - nowMs) / 1000))
  }
  if (session.status === 'ready') return cap
  return clamp(session.remainingSeconds ?? 0)
}

export function revisionTaskPreview(session) {
  const weak = session?.report?.weakTopics ?? []
  const focus = weak.length ? weak.join(', ') : session?.topic ?? ''
  return `Create a task for tomorrow, 9:00 AM: “Revise ${session?.topic ?? ''}” — focus on ${focus}.`
}

export function memoryPreview(session) {
  const weak = session?.report?.weakTopics ?? []
  const score = session?.report ? `${session.report.score}/${session.report.totalQuestions}` : ''
  return weak.length
    ? `Save to Personal Memory: study session on ${session.topic}, scored ${score}, weak topics: ${weak.join(', ')}.`
    : `Save to Personal Memory: study session on ${session?.topic ?? ''}, scored ${score}, no weak topics.`
}

// Phase C2: weekly teacher report + study task labels (pure helpers).
export function isRevisionTask(task) {
  const title = (task?.title ?? '').trim().toLowerCase()
  const description = (task?.description ?? '').toLowerCase()
  return title.startsWith('revise ') || description.includes('revision from your study session')
}

export function revisionNudge(task, now = new Date()) {
  if (!isRevisionTask(task) || task.status === 'completed' || !task.dueAt) return null
  const due = new Date(task.dueAt)
  if (Number.isNaN(due.getTime())) return null
  const startOfDay = (date) => new Date(date.getFullYear(), date.getMonth(), date.getDate())
  const days = Math.round((startOfDay(now) - startOfDay(due)) / 86400000)
  if (days > 0) return `Revision overdue by ${days} ${days === 1 ? 'day' : 'days'} — a short session today clears it.`
  if (days === 0) return 'Revision due today — your weak topics are waiting.'
  return null
}

export function weeklyHeadline(summary) {
  if (!summary?.hasData) return 'Your teacher report starts with your first session.'
  if (summary.completedSessions === 0) return 'A session is in progress — finish the quiz to start your report.'
  const score = summary.averageScore != null ? `, average ${summary.averageScore}/5` : ''
  return `${summary.completedSessions} ${summary.completedSessions === 1 ? 'session' : 'sessions'} this week${score}.`
}

export function trendBarPercent(day, maxStudiedSeconds) {
  if (!day || !maxStudiedSeconds) return 0
  return Math.max(0, Math.min(100, Math.round((day.studiedSeconds / maxStudiedSeconds) * 100)))
}
