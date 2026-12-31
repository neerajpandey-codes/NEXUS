import { useEffect, useMemo, useRef, useState } from 'react'
import { Check, Circle, Clock3, GraduationCap, LoaderCircle, Pencil, Plus, Trash2, X } from 'lucide-react'
import { useModalFocus } from '../../hooks/useModalFocus.js'
import { completeUserTask, createUserTask, deleteUserTask, fetchUserTasks, updateUserTask } from '../../lib/api.js'
import { browserTimeZone, groupTasksByDueDate, toLocalDateTimeInput, USER_TASKS_UPDATED_EVENT, validateTaskDraft } from '../../lib/personalWorkspace.js'
import { getDueWithin24Hours } from '../../lib/taskReminders.js'
import { isRevisionTask, revisionNudge } from '../../lib/studySession.js'

const initialDraft = { title: '', description: '', dueAt: '' }

function formatDueDate(value, timeZone) {
  if (!value) return 'No due date'
  try {
    return new Intl.DateTimeFormat(undefined, {
      timeZone: timeZone || browserTimeZone(), dateStyle: 'medium', timeStyle: 'short',
    }).format(new Date(value))
  } catch { return 'Due date unavailable' }
}

function TaskRow({ task, busy, onEdit, onComplete, onDelete, onStartStudy, compact = false }) {
  return <div className="flex min-w-0 items-start gap-3 border-t border-nexus-subtle py-3 first:border-t-0">
    <button type="button" disabled={busy} onClick={() => onComplete(task)} aria-label={task.status === 'completed' ? `Reopen ${task.title}` : `Complete ${task.title}`} className="mt-0.5 grid min-h-8 min-w-8 place-items-center rounded-lg text-nexus-cyan hover:bg-nexus-cyan/10 disabled:opacity-40">
      {task.status === 'completed' ? <Check size={16} /> : <Circle size={15} />}
    </button>
    <div className="min-w-0 flex-1">
      <p className={`break-words text-xs font-medium ${task.status === 'completed' ? 'text-slate-500 line-through' : 'text-slate-200'}`}>{task.title}{isRevisionTask(task) && task.status !== 'completed' && <span className="ml-2 rounded-full border border-nexus-cyan/30 bg-nexus-cyan/10 px-2 py-0.5 text-[9px] font-semibold uppercase tracking-wide text-nexus-cyan">Revision</span>}</p>
      {revisionNudge(task) && <p className="mt-1 text-[10px] leading-4 text-amber-200/90">{revisionNudge(task)}</p>}
      {task.description && <p className="mt-1 whitespace-pre-wrap break-words text-[10px] leading-4 text-slate-500">{task.description}</p>}
      <p className="mt-1.5 flex items-center gap-1 text-[9px] text-slate-500"><Clock3 size={11} aria-hidden="true" />{formatDueDate(task.dueAt, task.timezone)}{task.dueAt && <span className="text-slate-600">· {task.timezone}</span>}</p>
    </div>
    {!compact && <div className="flex shrink-0 items-center gap-1">
      {task.status !== 'completed' && onStartStudy && <button type="button" disabled={busy} onClick={() => onStartStudy(task)} aria-label={`Study ${task.title}`} title="Start a study session" className="grid min-h-9 min-w-9 place-items-center rounded-lg text-slate-500 hover:bg-nexus-cyan/10 hover:text-nexus-cyan disabled:opacity-40"><GraduationCap size={14} /></button>}
      <button type="button" disabled={busy} onClick={() => onEdit(task)} aria-label={`Edit ${task.title}`} className="grid min-h-9 min-w-9 place-items-center rounded-lg text-slate-500 hover:bg-white/[0.05] hover:text-slate-200 disabled:opacity-40"><Pencil size={13} /></button>
      <button type="button" disabled={busy} onClick={() => onDelete(task)} aria-label={`Delete ${task.title}`} className="grid min-h-9 min-w-9 place-items-center rounded-lg text-slate-500 hover:bg-rose-400/10 hover:text-rose-300 disabled:opacity-40"><Trash2 size={13} /></button>
    </div>}
  </div>
}

export default function TaskAgenda({ userId, authLoading, compact = false, onNavigate, onStartStudy }) {
  const [snapshot, setSnapshot] = useState(null)
  const [draft, setDraft] = useState(initialDraft)
  const [editingId, setEditingId] = useState(null)
  const [formOpen, setFormOpen] = useState(false)
  const [busyId, setBusyId] = useState(null)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [formError, setFormError] = useState('')
  const [confirmDeleteId, setConfirmDeleteId] = useState(null)
  const [refreshKey, setRefreshKey] = useState(0)
  const taskFormRef = useModalFocus({ active: formOpen, onEscape: () => { if (!saving) setFormOpen(false) } })
  const currentUserId = useRef(userId)
  currentUserId.current = userId

  useEffect(() => {
    if (authLoading || !userId) {
      setSnapshot(null)
      return undefined
    }
    const controller = new AbortController()
    setSnapshot({ userId, status: 'loading', tasks: [] })
    setError('')
    fetchUserTasks({ signal: controller.signal }).then((tasks) => {
      if (!controller.signal.aborted) setSnapshot({ userId, status: 'ready', tasks })
    }).catch((loadError) => {
      if (!controller.signal.aborted) {
        setSnapshot({ userId, status: 'error', tasks: [] })
        setError(loadError.message || 'Tasks could not be loaded.')
      }
    })
    return () => controller.abort()
  }, [authLoading, userId, refreshKey])

  useEffect(() => {
    if (!userId) return undefined
    const refresh = (event) => {
      if (event.detail?.userId === userId) setRefreshKey((current) => current + 1)
    }
    window.addEventListener(USER_TASKS_UPDATED_EVENT, refresh)
    return () => window.removeEventListener(USER_TASKS_UPDATED_EVENT, refresh)
  }, [userId])

  const matching = Boolean(userId && snapshot?.userId === userId)
  const loading = authLoading || Boolean(userId && (!matching || snapshot.status === 'loading'))
  const tasks = matching && snapshot.status === 'ready' ? snapshot.tasks : []
  const groups = useMemo(() => groupTasksByDueDate(tasks), [tasks])
  const dueNext24 = useMemo(() => {
    const todayIds = new Set(groups.today.map((task) => task.id))
    return getDueWithin24Hours(tasks).filter((task) => !todayIds.has(task.id))
  }, [groups.today, tasks])

  const openCreate = () => {
    setEditingId(null)
    setDraft(initialDraft)
    setFormError('')
    setFormOpen(true)
  }

  const openEdit = (task) => {
    setEditingId(task.id)
    setDraft({ title: task.title, description: task.description, dueAt: toLocalDateTimeInput(task.dueAt) })
    setFormError('')
    setFormOpen(true)
  }

  const submit = async (event) => {
    event.preventDefault()
    const validation = validateTaskDraft(draft)
    if (!validation.valid) { setFormError(validation.error); return }
    const owner = userId
    const payload = {
      title: validation.value.title,
      description: validation.value.description,
      dueAt: validation.value.dueAt ? new Date(validation.value.dueAt).toISOString() : null,
      timezone: browserTimeZone(),
    }
    setSaving(true)
    setFormError('')
    try {
      const saved = editingId
        ? await updateUserTask(editingId, payload)
        : await createUserTask(payload)
      if (currentUserId.current === owner) {
        setSnapshot((current) => current?.userId === owner && current.status === 'ready'
          ? { ...current, tasks: editingId
            ? current.tasks.map((task) => task.id === saved.id ? saved : task)
            : [saved, ...current.tasks] }
          : current)
        setFormOpen(false)
        setDraft(initialDraft)
      }
    } catch (saveError) {
      if (currentUserId.current === owner) setFormError(saveError.message || 'The task could not be saved.')
    } finally {
      if (currentUserId.current === owner) setSaving(false)
    }
  }

  const complete = async (task) => {
    const owner = userId
    setBusyId(task.id)
    setError('')
    try {
      const saved = task.status === 'completed'
        ? await updateUserTask(task.id, { status: 'pending' })
        : await completeUserTask(task.id)
      if (currentUserId.current === owner) setSnapshot((current) => current?.userId === owner
        ? { ...current, tasks: current.tasks.map((item) => item.id === saved.id ? saved : item) }
        : current)
    } catch (updateError) {
      if (currentUserId.current === owner) setError(updateError.message || 'The task status could not be updated.')
    } finally {
      if (currentUserId.current === owner) setBusyId(null)
    }
  }

  const remove = async (task) => {
    const owner = userId
    setBusyId(task.id)
    setError('')
    try {
      await deleteUserTask(task.id)
      if (currentUserId.current === owner) {
        setSnapshot((current) => current?.userId === owner
          ? { ...current, tasks: current.tasks.filter((item) => item.id !== task.id) }
          : current)
        setConfirmDeleteId(null)
      }
    } catch (deleteError) {
      if (currentUserId.current === owner) setError(deleteError.message || 'The task could not be deleted.')
    } finally {
      if (currentUserId.current === owner) setBusyId(null)
    }
  }

  const renderGroup = (title, items, { overdue = false, collapsible = false, limit = null } = {}) => {
    if (!items.length) return null
    const shown = limit ? items.slice(0, limit) : items
    const content = <ul className="mt-1">{shown.map((task) => <li key={task.id}>
      {confirmDeleteId === task.id ? <div className="flex items-center justify-between gap-3 border-t border-nexus-subtle py-3 text-xs"><span className="text-slate-300">Delete “{task.title}”?</span><span className="flex gap-2"><button type="button" disabled={busyId === task.id} onClick={() => setConfirmDeleteId(null)} className="min-h-9 rounded-lg px-3 text-slate-400 hover:bg-white/[0.05]">Keep</button><button type="button" disabled={busyId === task.id} onClick={() => remove(task)} className="min-h-9 rounded-lg bg-rose-400/10 px-3 text-rose-200 disabled:opacity-50">{busyId === task.id ? 'Deleting…' : 'Delete'}</button></span></div>
        : <TaskRow task={task} busy={busyId === task.id} onEdit={openEdit} onComplete={complete} onDelete={(item) => setConfirmDeleteId(item.id)} onStartStudy={onStartStudy} compact={compact} />}
    </li>)}</ul>
    return collapsible ? <details className="mt-4 border-t border-nexus-subtle pt-3"><summary className="cursor-pointer text-[10px] font-medium text-slate-500">{title} · {items.length}</summary>{content}</details>
      : <section className="mt-4 first:mt-0"><h4 className={`text-[10px] font-semibold uppercase tracking-[0.14em] ${overdue ? 'text-rose-300' : 'text-slate-500'}`}>{title} <span className="ml-1 font-normal text-slate-600">{items.length}</span></h4>{content}</section>
  }

  return <section aria-labelledby="task-agenda-heading" className="mt-5 rounded-2xl border border-nexus-border bg-nexus-panel/75 p-4 shadow-glass backdrop-blur-xl sm:p-5">
    <div className="flex flex-wrap items-center justify-between gap-3">
      <div><p className="text-[9px] font-medium uppercase tracking-[0.18em] text-nexus-cyan/70">Your day, organised</p><h3 id="task-agenda-heading" className="mt-1 text-sm font-semibold text-nexus-text sm:text-base">Tasks</h3></div>
      {userId && !authLoading && <button type="button" onClick={openCreate} className="inline-flex min-h-10 items-center gap-2 rounded-lg border border-nexus-cyan/20 bg-nexus-cyan/[0.06] px-3 text-[10px] font-medium text-nexus-cyan hover:bg-nexus-cyan/10"><Plus size={14} />Add task</button>}
    </div>
    {authLoading && <p role="status" className="mt-4 text-xs text-slate-500">Restoring your session…</p>}
    {!authLoading && !userId && <p className="mt-4 text-xs text-slate-500">Sign in or continue as a guest to keep your tasks private.</p>}
    {userId && loading && <p role="status" className="mt-4 inline-flex items-center gap-2 text-xs text-slate-500"><LoaderCircle size={13} className="animate-spin" />Loading your tasks…</p>}
    {userId && !loading && snapshot?.status === 'error' && <div className="mt-4"><p role="alert" className="text-xs text-rose-300">{error || 'Tasks could not be loaded.'}</p><button type="button" onClick={() => {
      const owner = userId
      const controller = new AbortController()
      setSnapshot({ userId: owner, status: 'loading', tasks: [] })
      setError('')
      fetchUserTasks({ signal: controller.signal }).then((value) => {
        if (currentUserId.current === owner) setSnapshot({ userId: owner, status: 'ready', tasks: value })
      }).catch((loadError) => {
        if (currentUserId.current === owner && !controller.signal.aborted) {
          setSnapshot({ userId: owner, status: 'error', tasks: [] })
          setError(loadError.message || 'Tasks could not be loaded.')
        }
      })
    }} className="mt-2 min-h-9 rounded-lg border border-nexus-subtle px-3 text-[10px] text-slate-300">Try again</button></div>}
    {userId && !loading && snapshot?.status === 'ready' && <>
      {error && <p role="alert" className="mt-3 text-[10px] text-rose-300">{error}</p>}
      {compact && groups.overdue.length === 0 && groups.today.length === 0 && dueNext24.length === 0 && <p className="mt-4 rounded-xl border border-dashed border-nexus-subtle px-4 py-4 text-xs text-slate-500">No open tasks are due today. Add a task or review what is coming next.</p>}
      {!compact && tasks.length === 0 ? <div className="mt-4 rounded-xl border border-dashed border-nexus-subtle px-4 py-5 text-center"><p className="text-xs text-slate-400">No tasks yet</p><p className="mt-1 text-[10px] text-slate-600">Add a task to give your day a clear next step.</p></div> : <div className="mt-4">
        {compact ? <>
          {renderGroup('Overdue', groups.overdue, { overdue: true, limit: 2 })}
          {renderGroup('Today', groups.today, { limit: 4 })}
          {renderGroup('Due in next 24 hours', dueNext24, { limit: 4 })}
          {groups.upcoming.length > dueNext24.length && <p className="mt-3 text-[10px] text-slate-600">{groups.upcoming.length - dueNext24.length} more upcoming {groups.upcoming.length - dueNext24.length === 1 ? 'task' : 'tasks'} · open My Tasks to review</p>}
        </> : <>
          {renderGroup('Overdue', groups.overdue, { overdue: true })}
          {renderGroup('Today', groups.today)}
          {renderGroup('Upcoming', groups.upcoming)}
          {renderGroup('Unscheduled', groups.unscheduled)}
          {renderGroup('Completed', groups.completed, { collapsible: true })}
        </>}
      </div>}
      {compact && userId && <button type="button" onClick={() => onNavigate?.('My Tasks')} className="mt-3 min-h-9 rounded-lg px-2 text-[10px] font-medium text-nexus-cyan/80 hover:bg-nexus-cyan/[0.05] hover:text-nexus-cyan">View all tasks →</button>}
    </>}

    {formOpen && <div className="fixed inset-0 z-[80] flex items-center justify-center bg-black/70 p-4" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget && !saving) setFormOpen(false) }}>
      <form ref={taskFormRef} role="dialog" aria-modal="true" aria-labelledby="task-form-title" tabIndex={-1} onSubmit={submit} className="max-h-[90dvh] w-full max-w-lg overflow-y-auto rounded-2xl border border-nexus-border bg-nexus-elevated p-4 shadow-2xl sm:p-5">
        <div className="flex items-center justify-between"><h3 id="task-form-title" className="text-sm font-semibold text-white">{editingId ? 'Edit task' : 'Add a task'}</h3><button type="button" disabled={saving} aria-label="Close task form" onClick={() => setFormOpen(false)} className="grid min-h-9 min-w-9 place-items-center rounded-lg text-slate-400 hover:bg-white/[0.05]"><X size={15} /></button></div>
        <label className="mt-4 block text-[10px] text-slate-400" htmlFor="task-title">Task title<input id="task-title" autoFocus value={draft.title} maxLength={160} onChange={(event) => setDraft((value) => ({ ...value, title: event.target.value }))} className="mt-1 h-11 w-full rounded-lg border border-nexus-subtle bg-nexus-input px-3 text-xs text-white outline-none focus:border-nexus-cyan/40" placeholder="What needs to get done?" /></label>
        <label className="mt-3 block text-[10px] text-slate-400" htmlFor="task-description">Notes (optional)<textarea id="task-description" rows={3} maxLength={2_000} value={draft.description} onChange={(event) => setDraft((value) => ({ ...value, description: event.target.value }))} className="mt-1 w-full resize-y rounded-lg border border-nexus-subtle bg-nexus-input p-3 text-xs text-white outline-none focus:border-nexus-cyan/40" /></label>
        <label className="mt-3 block text-[10px] text-slate-400" htmlFor="task-due-date">Due date and time (optional)<input id="task-due-date" type="datetime-local" value={draft.dueAt} onChange={(event) => setDraft((value) => ({ ...value, dueAt: event.target.value }))} className="mt-1 h-11 w-full rounded-lg border border-nexus-subtle bg-nexus-input px-3 text-xs text-white outline-none focus:border-nexus-cyan/40" /></label>
        <p className="mt-1 text-[9px] text-slate-600">Times use your device time zone: {browserTimeZone()}.</p>
        {formError && <p role="alert" className="mt-3 text-[10px] text-rose-300">{formError}</p>}
        <div className="mt-4 flex justify-end gap-2"><button type="button" disabled={saving} onClick={() => setFormOpen(false)} className="min-h-10 rounded-lg px-3 text-[10px] text-slate-400 hover:bg-white/[0.05]">Cancel</button><button type="submit" disabled={saving} className="nexus-primary-button inline-flex min-h-10 items-center gap-2 rounded-lg px-4 text-xs disabled:opacity-50">{saving && <LoaderCircle size={12} className="animate-spin" />}{saving ? 'Saving…' : editingId ? 'Save changes' : 'Create task'}</button></div>
      </form>
    </div>}
  </section>
}
