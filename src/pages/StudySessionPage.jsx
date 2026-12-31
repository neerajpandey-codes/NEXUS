import { useEffect, useRef, useState } from 'react'
import {
  BookOpenCheck, Check, GraduationCap, LoaderCircle, Pause, Play, RotateCcw, X,
} from 'lucide-react'
import { useAuth } from '../context/AuthContext.js'
import {
  confirmStudyMemory,
  confirmStudyRevisionTask,
  createStudySession,
  deleteStudySession,
  fetchStudySessions,
  fetchUserTasks,
  retryStudyGrading,
  retryStudyPack,
  studyTimerAction,
  submitStudyAnswers,
} from '../lib/api.js'
import { browserTimeZone, notifyUserTasksUpdated } from '../lib/personalWorkspace.js'
import {
  STUDY_DURATIONS,
  formatCountdown,
  formatStudiedTime,
  memoryPreview,
  remainingSeconds,
  revisionTaskPreview,
  validateStudyTopic,
} from '../lib/studySession.js'

const panelClass = 'rounded-2xl border border-nexus-border bg-nexus-panel p-4 shadow-[0_14px_36px_rgb(0_0_0/0.36),inset_0_1px_0_rgb(255_255_255/0.05)] sm:p-5'
const inputClass = 'mt-1 w-full rounded-lg border border-nexus-subtle bg-nexus-input px-3 text-sm text-white outline-none focus:border-nexus-cyan/40'
const secondaryButton = 'inline-flex min-h-10 items-center gap-2 rounded-lg border border-nexus-border bg-nexus-elevated px-3 text-xs font-medium text-slate-100 transition hover:border-nexus-cyan/40 hover:bg-nexus-hover hover:text-white disabled:opacity-50'

function Notes({ notes }) {
  return <div className="space-y-4">
    {notes.map((section) => <section key={section.heading}>
      <h4 className="flex items-center gap-2 text-sm font-semibold text-white"><span aria-hidden="true" className="h-4 w-1 rounded bg-nexus-cyan" />{section.heading}</h4>
      <ul className="mt-1.5 list-disc space-y-1 pl-5 text-sm leading-6 text-slate-300">
        {section.points.map((point) => <li key={point}>{point}</li>)}
      </ul>
    </section>)}
  </div>
}

export default function StudySessionPage({ initialTask = null, initialSession = null, onNavigate }) {
  const auth = useAuth()
  const [sessions, setSessions] = useState([])
  const [tasks, setTasks] = useState([])
  const [active, setActive] = useState(null)
  const [topic, setTopic] = useState(initialTask?.title ?? '')
  const [taskId, setTaskId] = useState(initialTask?.id ?? '')
  const [duration, setDuration] = useState(25)
  const [answers, setAnswers] = useState(['', '', '', '', ''])
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  const [formError, setFormError] = useState('')
  const [confirming, setConfirming] = useState('')
  const [confirmingRemove, setConfirmingRemove] = useState(false)
  const [nowMs, setNowMs] = useState(Date.now())
  const ownerRef = useRef(auth.userId)
  ownerRef.current = auth.userId

  useEffect(() => {
    if (initialTask) {
      setTopic(initialTask.title ?? '')
      setTaskId(initialTask.id ?? '')
    }
  }, [initialTask])

  // Phase C1: a session confirmed from chat opens here ready to study.
  useEffect(() => {
    if (initialSession) {
      setActive(initialSession)
      setSessions((current) => [initialSession, ...current.filter((item) => item.id !== initialSession.id)])
      if (initialSession.answers?.length === 5) setAnswers(initialSession.answers)
    }
  }, [initialSession])

  useEffect(() => {
    if (auth.isLoading || !auth.isAuthenticated) return undefined
    const controller = new AbortController()
    const owner = auth.userId
    Promise.all([
      fetchStudySessions({ signal: controller.signal }),
      fetchUserTasks({ signal: controller.signal }).catch(() => []),
    ]).then(([loadedSessions, loadedTasks]) => {
      if (controller.signal.aborted || ownerRef.current !== owner) return
      setSessions(loadedSessions)
      setTasks(loadedTasks.filter((task) => task.status !== 'completed'))
      const launched = initialSession
        ? loadedSessions.find((session) => session.id === initialSession.id) ?? initialSession
        : null
      const resumable = launched ?? loadedSessions.find((session) => session.status !== 'completed')
      if (resumable) {
        setActive(resumable)
        if (resumable.answers?.length === 5) setAnswers(resumable.answers)
      }
    }).catch((loadError) => {
      if (!controller.signal.aborted && ownerRef.current === owner) {
        setError(loadError.message || 'Study Sessions could not be loaded.')
      }
    })
    return () => controller.abort()
  }, [auth.isLoading, auth.isAuthenticated, auth.userId])

  const remaining = active ? remainingSeconds(active, nowMs) : 0
  useEffect(() => {
    if (active?.status !== 'studying') return undefined
    const timer = setInterval(() => setNowMs(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [active?.status, active?.id])

  useEffect(() => {
    if (active?.status === 'studying' && remaining <= 0 && busy !== 'timer') {
      run('timer', () => studyTimerAction(active.id, 'finish'))
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active?.status, remaining])

  const applySession = (session) => {
    setActive(session)
    setSessions((current) => [session, ...current.filter((item) => item.id !== session.id)])
    if (session.answers?.length === 5) setAnswers(session.answers)
  }

  async function run(label, action, { keepError = false } = {}) {
    const owner = auth.userId
    setBusy(label)
    if (!keepError) setError('')
    try {
      const session = await action()
      if (ownerRef.current === owner && session) applySession(session)
      return session
    } catch (actionError) {
      if (ownerRef.current === owner) {
        setError(actionError.message || 'Something went wrong. Your session is saved — please try again.')
        // Refresh so pack_failed / grading_failed state shows with Retry.
        fetchStudySessions().then((loaded) => {
          if (ownerRef.current !== owner) return
          setSessions(loaded)
          const current = loaded.find((item) => item.id === active?.id) ?? loaded[0]
          if (current) applySession(current)
        }).catch(() => {})
      }
      return null
    } finally {
      if (ownerRef.current === owner) setBusy('')
    }
  }

  const startSession = async (event) => {
    event.preventDefault()
    const validation = validateStudyTopic(topic, { hasTask: Boolean(taskId) })
    if (!validation.valid) { setFormError(validation.error); return }
    setFormError('')
    await run('create', () => createStudySession({
      topic: validation.value,
      taskId: taskId || null,
      durationMinutes: duration,
    }, { idempotencyKey: globalThis.crypto?.randomUUID?.() ?? null }))
  }

  const submitAnswers = async (event) => {
    event.preventDefault()
    await run('grade', () => submitStudyAnswers(active.id, answers))
  }

  const confirmRevision = async () => {
    const session = await run('revision', () => confirmStudyRevisionTask(active.id, browserTimeZone()))
    if (session?.revisionTaskId) {
      notifyUserTasksUpdated(auth.userId)
      setConfirming('')
    }
  }

  const confirmMemory = async () => {
    const session = await run('memory', () => confirmStudyMemory(active.id, browserTimeZone()))
    if (session?.memoryId) setConfirming('')
  }

  const openSession = (session) => {
    setActive(session)
    setError('')
    setConfirming('')
    setConfirmingRemove(false)
    setAnswers(session.answers?.length === 5 ? session.answers : ['', '', '', '', ''])
  }

  const removeUnfinished = async () => {
    if (!active || active.status === 'completed') return
    const owner = auth.userId
    const removingId = active.id
    setBusy('remove')
    setError('')
    try {
      await deleteStudySession(removingId)
      if (ownerRef.current !== owner) return
      setSessions((current) => current.filter((item) => item.id !== removingId))
      setActive(null)
      setTopic('')
      setTaskId('')
      setAnswers(['', '', '', '', ''])
      setConfirmingRemove(false)
    } catch (removeError) {
      if (ownerRef.current === owner) {
        setError(removeError.message || 'That session could not be removed. Please try again.')
      }
    } finally {
      if (ownerRef.current === owner) setBusy('')
    }
  }

  return <div className="mx-auto w-full max-w-4xl pb-10">
    <header className="mb-5">
      <p className="flex items-center gap-2 text-[10px] font-medium uppercase tracking-[0.18em] text-nexus-cyan/75">
        <GraduationCap size={14} />AI teacher, not just a timer
      </p>
      <h2 className="mt-2 text-2xl font-semibold tracking-tight text-white">Study Session</h2>
      <p className="mt-2 max-w-2xl text-xs leading-5 text-nexus-muted">
        Pick a topic. NEXUS builds your notes and a 5-question quiz, times your study,
        checks your answers, explains every mistake, and ends with a report.
      </p>
    </header>

    {!auth.isLoading && !auth.isAuthenticated && <section className={panelClass}>
      <p className="text-sm text-slate-300">Sign in or continue as a guest to start a private study session.</p>
      <button type="button" onClick={() => onNavigate?.('Account')} className="nexus-primary-button mt-3 inline-flex min-h-10 items-center rounded-lg px-4 text-xs">
        Open Account
      </button>
    </section>}

    {auth.isAuthenticated && <>
      {error && <div role="alert" className="mb-4 rounded-xl border border-rose-300/20 bg-rose-400/[0.06] px-4 py-3 text-xs leading-5 text-rose-200">
        {error}
        {active?.status === 'pack_failed' && <button type="button" disabled={busy === 'pack'} onClick={() => run('pack', () => retryStudyPack(active.id))} className={`${secondaryButton} ml-3`}>
          {busy === 'pack' ? <LoaderCircle size={13} className="animate-spin" /> : <RotateCcw size={13} />}Retry study pack
        </button>}
        {active?.status === 'grading_failed' && <button type="button" disabled={busy === 'grade'} onClick={() => run('grade', () => retryStudyGrading(active.id))} className={`${secondaryButton} ml-3`}>
          {busy === 'grade' ? <LoaderCircle size={13} className="animate-spin" /> : <RotateCcw size={13} />}Retry grading
        </button>}
      </div>}

      {(!active || active.status === 'completed') && <section className={panelClass}>
        <h3 className="text-sm font-semibold text-white">Start a new session</h3>
        <form onSubmit={startSession} className="mt-3">
          <label className="block text-xs text-slate-400" htmlFor="study-topic">
            What do you want to study?
            <input
              id="study-topic" value={topic} maxLength={200}
              onChange={(event) => setTopic(event.target.value)}
              className={`${inputClass} h-11`}
              placeholder="Physics chapter 5, Laws of Motion"
            />
          </label>
          <div className="mt-3 grid gap-3 sm:grid-cols-2">
            <label className="block text-xs text-slate-400" htmlFor="study-task">
              Start from a task (optional)
              <select id="study-task" value={taskId} onChange={(event) => setTaskId(event.target.value)} className={`${inputClass} h-11`}>
                <option value="">No task — just the topic</option>
                {tasks.map((task) => <option key={task.id} value={task.id}>{task.title}</option>)}
              </select>
            </label>
            <fieldset>
              <legend className="text-xs text-slate-400">Study time</legend>
              <div className="mt-1 flex flex-wrap gap-2">
                {STUDY_DURATIONS.map((minutes) => <button
                  key={minutes} type="button" onClick={() => setDuration(minutes)}
                  aria-pressed={duration === minutes}
                  className={`min-h-10 rounded-lg border px-3 text-xs font-medium transition ${duration === minutes ? 'border-nexus-cyan bg-nexus-cyan font-semibold text-[#06231a] shadow-[0_6px_18px_rgb(var(--nexus-cyan)/0.25)]' : 'border-nexus-border bg-nexus-elevated text-slate-200 hover:border-nexus-cyan/40 hover:text-white'}`}
                >{minutes} min</button>)}
              </div>
            </fieldset>
          </div>
          {formError && <p role="alert" className="mt-3 text-xs text-rose-300">{formError}</p>}
          <button type="submit" disabled={busy === 'create'} className="nexus-primary-button mt-4 inline-flex min-h-11 items-center gap-2 rounded-lg px-4 text-sm disabled:opacity-50">
            {busy === 'create' ? <LoaderCircle size={15} className="animate-spin" /> : <BookOpenCheck size={15} />}
            {busy === 'create' ? 'Building your study pack…' : 'Build my study pack'}
          </button>
          <p className="mt-2 text-[11px] text-slate-500">Notes and quiz are generated by AI. Nothing is saved to your tasks or memory without your confirmation.</p>
        </form>
      </section>}

      {active && active.status !== 'completed' && <section className={`${panelClass} mt-4`}>
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h3 className="text-base font-semibold text-white">{active.topic}</h3>
            <p className="mt-1 text-xs text-slate-500">{active.durationMinutes} minute session</p>
          </div>
          {(active.status === 'ready' || active.status === 'studying' || active.status === 'paused') && <div className="text-right">
            <p className="text-3xl font-semibold tabular-nums text-nexus-cyan" aria-label="Time remaining">{formatCountdown(remaining)}</p>
            <p className="text-[11px] text-slate-500">{active.status === 'paused' ? 'Paused' : active.status === 'ready' ? 'Ready when you are' : 'Studying…'}</p>
          </div>}
        </div>

        <div className="mt-3 flex flex-wrap items-center gap-2">
          {!confirmingRemove
            ? <button type="button" onClick={() => setConfirmingRemove(true)} className={secondaryButton}>Remove this session &amp; start new</button>
            : <>
              <span className="text-xs text-slate-300">Remove “{active.topic}”? Completed reports are never removed.</span>
              <button type="button" disabled={busy === 'remove'} onClick={removeUnfinished} className="inline-flex min-h-10 items-center gap-2 rounded-lg bg-rose-400/10 px-3 text-xs font-medium text-rose-200 disabled:opacity-50">
                {busy === 'remove' && <LoaderCircle size={13} className="animate-spin" />}Yes, remove it
              </button>
              <button type="button" disabled={busy === 'remove'} onClick={() => setConfirmingRemove(false)} className={secondaryButton}>Keep it</button>
            </>}
        </div>

        {active.status === 'pack_failed' && <div className="mt-4">
          <p className="text-sm text-slate-300">The study pack could not be built. Your session is saved.</p>
          <button type="button" disabled={busy === 'pack'} onClick={() => run('pack', () => retryStudyPack(active.id))} className={`${secondaryButton} mt-3`}>
            {busy === 'pack' ? <LoaderCircle size={13} className="animate-spin" /> : <RotateCcw size={13} />}Retry study pack
          </button>
        </div>}

        {(active.status === 'ready' || active.status === 'studying' || active.status === 'paused') && <>
          <div className="mt-4 flex flex-wrap gap-2">
            {active.status === 'ready' && <button type="button" disabled={busy === 'timer'} onClick={() => run('timer', () => studyTimerAction(active.id, 'start'))} className="nexus-primary-button inline-flex min-h-11 items-center gap-2 rounded-lg px-4 text-sm disabled:opacity-50">
              <Play size={15} />Start studying
            </button>}
            {active.status === 'studying' && <button type="button" disabled={busy === 'timer'} onClick={() => run('timer', () => studyTimerAction(active.id, 'pause'))} className={secondaryButton}>
              <Pause size={13} />Pause
            </button>}
            {active.status === 'paused' && <button type="button" disabled={busy === 'timer'} onClick={() => run('timer', () => studyTimerAction(active.id, 'resume'))} className="nexus-primary-button inline-flex min-h-11 items-center gap-2 rounded-lg px-4 text-sm disabled:opacity-50">
              <Play size={15} />Resume
            </button>}
            <button type="button" disabled={busy === 'timer'} onClick={() => run('timer', () => studyTimerAction(active.id, 'finish'))} className={secondaryButton}>
              Finish early &amp; take the quiz
            </button>
          </div>
          <div className="mt-5 border-t border-nexus-subtle pt-4">
            <h4 className="mb-3 text-xs font-semibold uppercase tracking-[0.14em] text-slate-500">Your notes</h4>
            <Notes notes={active.notes} />
          </div>
        </>}

        {(active.status === 'quiz' || active.status === 'grading_failed') && <form onSubmit={submitAnswers} className="mt-4">
          <h4 className="text-sm font-semibold text-white">Quiz — answer in your own words</h4>
          <p className="mt-1 text-xs text-slate-500">Studied for {formatStudiedTime(active.studiedSeconds)}. The AI checks each answer and explains any mistake.</p>
          <div className="mt-4 space-y-4">
            {active.questions.map((question, index) => <label key={question.question} className="block text-sm text-slate-200" htmlFor={`study-answer-${index}`}>
              <span className="font-medium">{index + 1}. {question.question}</span>
              <span className="ml-2 text-[11px] text-slate-500">{question.subtopic}</span>
              <textarea
                id={`study-answer-${index}`} rows={3} maxLength={2000}
                disabled={busy === 'grade'}
                value={answers[index] ?? ''}
                onChange={(event) => setAnswers((current) => current.map((item, itemIndex) => itemIndex === index ? event.target.value : item))}
                className={`${inputClass} resize-y p-3`}
                placeholder="Write your answer…"
              />
            </label>)}
          </div>
          <button type="submit" disabled={busy === 'grade'} className="nexus-primary-button mt-4 inline-flex min-h-11 items-center gap-2 rounded-lg px-4 text-sm disabled:opacity-50">
            {busy === 'grade' ? <LoaderCircle size={15} className="animate-spin" /> : <Check size={15} />}
            {busy === 'grade' ? 'Checking your answers…' : 'Submit answers'}
          </button>
          {busy === 'grade' && <p role="status" aria-live="polite" className="mt-2 text-xs text-slate-500">The AI is checking all 5 answers — usually a few seconds. Your answers are saved, so nothing is lost if it takes longer.</p>}
          {active.status === 'grading_failed' && <p className="mt-2 text-xs text-slate-500">Grading failed last time — your answers above are saved. Submit again or use Retry grading.</p>}
        </form>}
      </section>}

      {active?.status === 'completed' && active.report && <section className={`${panelClass} mt-4`}>
        <p className="text-[10px] font-medium uppercase tracking-[0.18em] text-nexus-cyan/75">Session report</p>
        <div className="mt-2 flex flex-wrap items-end gap-x-4 gap-y-1">
          <h3 className="rounded-xl border border-nexus-cyan/35 bg-nexus-cyan/[0.12] px-3 py-1 text-3xl font-semibold text-nexus-cyan">{active.report.score}/{active.report.totalQuestions}</h3>
          <p className="pb-1 text-sm text-slate-400">{active.topic} · studied {formatStudiedTime(active.report.studiedSeconds)} of {active.report.plannedMinutes} minutes</p>
        </div>
        <p className="mt-3 text-sm leading-6 text-slate-300">{active.report.summary}</p>
        <div className="mt-4 grid gap-3 sm:grid-cols-2">
          <div className="rounded-xl border border-rose-300/25 bg-rose-400/[0.06] p-3">
            <h4 className="text-xs font-semibold uppercase tracking-[0.14em] text-rose-200">Weak topics</h4>
            {active.report.weakTopics.length
              ? <p className="mt-2 flex flex-wrap gap-1.5">{active.report.weakTopics.map((topic) => <span key={topic} className="rounded-full border border-rose-300/30 bg-rose-400/10 px-2.5 py-1 text-xs font-medium text-rose-100">{topic}</span>)}</p>
              : <p className="mt-1.5 text-sm text-emerald-200">None — clean session.</p>}
          </div>
          <div className="rounded-xl border border-nexus-cyan/30 bg-nexus-cyan/[0.07] p-3">
            <h4 className="text-xs font-semibold uppercase tracking-[0.14em] text-nexus-cyan">Next step</h4>
            <p className="mt-1.5 text-sm text-slate-200">{active.report.nextStep}</p>
          </div>
        </div>

        <div className="mt-5 space-y-3 border-t border-nexus-subtle pt-4">
          {active.results.map((result, index) => <article key={result.question} className={`rounded-xl border p-3 ${result.correct ? 'border-emerald-300/25 bg-emerald-400/[0.05]' : 'border-rose-300/25 bg-rose-400/[0.05]'}`}>
            <p className="text-sm font-medium text-white">
              <span className={result.correct ? 'text-emerald-300' : 'text-rose-300'} aria-label={result.correct ? 'Correct' : 'Incorrect'}>{result.correct ? '✓' : '✗'}</span>
              {' '}{index + 1}. {result.question}
            </p>
            <p className="mt-1.5 text-xs text-slate-500">Your answer: {result.yourAnswer || '(blank)'}</p>
            <p className="mt-1.5 text-sm leading-6 text-slate-300">{result.feedback}</p>
            {!result.correct && <p className="mt-1.5 text-sm leading-6 text-slate-400"><span className="font-medium text-slate-200">Correct answer:</span> {result.correctAnswer}</p>}
          </article>)}
        </div>

        <div className="mt-5 flex flex-wrap gap-2 border-t border-nexus-subtle pt-4">
          {active.revisionTaskId
            ? <span className="inline-flex min-h-10 items-center gap-2 rounded-lg border border-emerald-300/20 px-3 text-xs text-emerald-200"><Check size={13} />Revision task created for tomorrow</span>
            : <button type="button" onClick={() => setConfirming('revision')} className={secondaryButton}>Create revision task for tomorrow</button>}
          {active.memoryId
            ? <span className="inline-flex min-h-10 items-center gap-2 rounded-lg border border-emerald-300/20 px-3 text-xs text-emerald-200"><Check size={13} />Saved to Personal Memory</span>
            : <button type="button" onClick={() => setConfirming('memory')} className={secondaryButton}>Save weak topics to Personal Memory</button>}
          <button type="button" onClick={() => { setActive(null); setTopic(''); setTaskId(''); setAnswers(['', '', '', '', '']) }} className={secondaryButton}>
            Start another session
          </button>
        </div>

        {confirming && <div role="dialog" aria-label="Confirm" className="mt-4 rounded-xl border border-nexus-cyan/25 bg-nexus-cyan/[0.05] p-4">
          <p className="text-sm leading-6 text-slate-200">
            {confirming === 'revision' ? revisionTaskPreview(active) : memoryPreview(active)}
          </p>
          <div className="mt-3 flex gap-2">
            <button
              type="button"
              disabled={busy === 'revision' || busy === 'memory'}
              onClick={confirming === 'revision' ? confirmRevision : confirmMemory}
              className="nexus-primary-button inline-flex min-h-10 items-center gap-2 rounded-lg px-4 text-xs disabled:opacity-50"
            >
              {(busy === 'revision' || busy === 'memory') && <LoaderCircle size={13} className="animate-spin" />}
              Confirm
            </button>
            <button type="button" onClick={() => setConfirming('')} className={secondaryButton}>
              <X size={13} />Cancel
            </button>
          </div>
          <p className="mt-2 text-[11px] text-slate-500">Nothing happens until you confirm. Cancel makes no changes.</p>
        </div>}
      </section>}

      {sessions.length > 0 && <section className={`${panelClass} mt-4`}>
        <h3 className="text-sm font-semibold text-white">Past sessions</h3>
        <ul className="mt-2 divide-y divide-nexus-subtle">
          {sessions.map((session) => <li key={session.id}>
            <button type="button" onClick={() => openSession(session)} className="flex w-full items-center justify-between gap-3 py-3 text-left">
              <span className="min-w-0">
                <span className="block truncate text-sm text-slate-200">{session.topic}</span>
                <span className="mt-0.5 block text-[11px] text-slate-500">
                  {new Date(session.createdAt).toLocaleDateString(undefined, { day: 'numeric', month: 'short' })}
                  {' · '}{session.durationMinutes} min
                  {session.report?.weakTopics?.length ? ` · weak: ${session.report.weakTopics.join(', ')}` : ''}
                </span>
              </span>
              <span className="shrink-0 text-sm font-medium text-slate-300">
                {session.status === 'completed' && session.report
                  ? `${session.report.score}/${session.report.totalQuestions}`
                  : session.status.replace('_', ' ')}
              </span>
            </button>
          </li>)}
        </ul>
      </section>}
    </>}
  </div>
}
