import { useEffect, useRef, useState } from 'react'
import { LoaderCircle, Pencil, Plus, Trash2, X } from 'lucide-react'
import { createPersonalMemory, deletePersonalMemory, fetchPersonalMemories, updatePersonalMemory } from '../../lib/api.js'
import { validateMemoryText } from '../../lib/personalWorkspace.js'

export default function PersonalMemoryManager({ userId, authenticated, authLoading }) {
  const [snapshot, setSnapshot] = useState(null)
  const [draft, setDraft] = useState('')
  const [editingId, setEditingId] = useState(null)
  const [saving, setSaving] = useState(false)
  const [busyId, setBusyId] = useState(null)
  const [error, setError] = useState('')
  const [formError, setFormError] = useState('')
  const currentUserId = useRef(userId)
  currentUserId.current = userId

  useEffect(() => {
    if (authLoading || !authenticated || !userId) {
      setSnapshot(null)
      return undefined
    }
    const controller = new AbortController()
    setSnapshot({ userId, status: 'loading', memories: [] })
    setError('')
    fetchPersonalMemories({ signal: controller.signal }).then((memories) => {
      if (!controller.signal.aborted) setSnapshot({ userId, status: 'ready', memories })
    }).catch((loadError) => {
      if (!controller.signal.aborted) {
        setSnapshot({ userId, status: 'error', memories: [] })
        setError(loadError.message || 'Saved information could not be loaded.')
      }
    })
    return () => controller.abort()
  }, [authLoading, authenticated, userId])

  const matching = Boolean(userId && snapshot?.userId === userId)
  const loading = authLoading || Boolean(authenticated && userId && (!matching || snapshot.status === 'loading'))
  const memories = matching && snapshot.status === 'ready' ? snapshot.memories : []

  const startCreate = () => { setEditingId(null); setDraft(''); setFormError('') }
  const startEdit = (memory) => { setEditingId(memory.id); setDraft(memory.content); setFormError('') }

  const save = async (event) => {
    event.preventDefault()
    const checked = validateMemoryText(draft)
    if (!checked.valid) { setFormError(checked.error); return }
    const owner = userId
    setSaving(true)
    setFormError('')
    try {
      const saved = editingId
        ? await updatePersonalMemory(editingId, checked.value)
        : await createPersonalMemory(checked.value)
      if (currentUserId.current === owner) {
        setSnapshot((current) => current?.userId === owner && current.status === 'ready'
          ? { ...current, memories: editingId
            ? current.memories.map((item) => item.id === saved.id ? saved : item)
            : [saved, ...current.memories] }
          : current)
        setDraft('')
        setEditingId(null)
      }
    } catch (saveError) {
      if (currentUserId.current === owner) setFormError(saveError.message || 'Saved information could not be saved.')
    } finally {
      if (currentUserId.current === owner) setSaving(false)
    }
  }

  const remove = async (memory) => {
    const owner = userId
    setBusyId(memory.id)
    setError('')
    try {
      await deletePersonalMemory(memory.id)
      if (currentUserId.current === owner) setSnapshot((current) => current?.userId === owner
        ? { ...current, memories: current.memories.filter((item) => item.id !== memory.id) }
        : current)
    } catch (deleteError) {
      if (currentUserId.current === owner) setError(deleteError.message || 'Saved information could not be deleted.')
    } finally {
      if (currentUserId.current === owner) setBusyId(null)
    }
  }

  return <div className="py-3">
    <p className="text-[10px] leading-5 text-slate-500">Add details you choose to keep for your account. NEXUS does not automatically infer or save personal information. Each entry is private to this account.</p>
    {authLoading && <p role="status" className="mt-3 text-xs text-slate-500">Restoring your account…</p>}
    {!authLoading && !authenticated && <p className="mt-3 text-xs text-slate-500">Sign in or continue as a guest to manage private saved information.</p>}
    {authenticated && loading && <p role="status" className="mt-3 inline-flex items-center gap-2 text-xs text-slate-500"><LoaderCircle size={13} className="animate-spin" />Loading saved information…</p>}
    {authenticated && !loading && snapshot?.status === 'error' && <div className="mt-3"><p role="alert" className="text-xs text-rose-300">{error}</p><button type="button" onClick={() => {
      const owner = userId
      const controller = new AbortController()
      setSnapshot({ userId: owner, status: 'loading', memories: [] })
      setError('')
      fetchPersonalMemories({ signal: controller.signal }).then((items) => {
        if (currentUserId.current === owner) setSnapshot({ userId: owner, status: 'ready', memories: items })
      }).catch((loadError) => {
        if (currentUserId.current === owner && !controller.signal.aborted) {
          setSnapshot({ userId: owner, status: 'error', memories: [] })
          setError(loadError.message || 'Saved information could not be loaded.')
        }
      })
    }} className="mt-2 min-h-9 rounded-lg border border-nexus-subtle px-3 text-[10px] text-slate-300">Try again</button></div>}
    {authenticated && !loading && snapshot?.status === 'ready' && <>
      {error && <p role="alert" className="mt-3 text-[10px] text-rose-300">{error}</p>}
      {memories.length === 0 && <p className="mt-4 rounded-xl border border-dashed border-nexus-subtle px-4 py-4 text-center text-[10px] text-slate-500">No saved information yet.</p>}
      <ul className="mt-3 space-y-2">{memories.map((memory) => <li key={memory.id} className="flex min-w-0 items-start gap-3 rounded-xl border border-nexus-subtle bg-black/[0.08] p-3">
        <p className="min-w-0 flex-1 whitespace-pre-wrap break-words text-xs leading-5 text-slate-300">{memory.content}</p>
        <div className="flex shrink-0 gap-1"><button type="button" disabled={busyId === memory.id} onClick={() => startEdit(memory)} aria-label="Edit saved information" className="grid min-h-9 min-w-9 place-items-center rounded-lg text-slate-500 hover:bg-white/[0.05] hover:text-slate-200"><Pencil size={13} /></button><button type="button" disabled={busyId === memory.id} onClick={() => remove(memory)} aria-label="Delete saved information" className="grid min-h-9 min-w-9 place-items-center rounded-lg text-slate-500 hover:bg-rose-400/10 hover:text-rose-300">{busyId === memory.id ? <LoaderCircle size={13} className="animate-spin" /> : <Trash2 size={13} />}</button></div>
      </li>)}</ul>
      <form onSubmit={save} className="mt-4 border-t border-nexus-subtle pt-4">
        <label htmlFor="personal-memory-content" className="block text-[10px] text-slate-400">{editingId ? 'Edit saved information' : 'Add information'}
          <textarea id="personal-memory-content" rows={2} maxLength={500} value={draft} onChange={(event) => { setDraft(event.target.value); setFormError('') }} placeholder="A preference, goal, or project detail you want to keep…" className="mt-1 w-full resize-y rounded-lg border border-nexus-subtle bg-nexus-input p-3 text-xs text-white outline-none focus:border-nexus-cyan/40" />
        </label>
        {formError && <p role="alert" className="mt-2 text-[10px] text-rose-300">{formError}</p>}
        <div className="mt-2 flex flex-wrap justify-end gap-2">{editingId && <button type="button" disabled={saving} onClick={() => { setEditingId(null); setDraft(''); setFormError('') }} className="inline-flex min-h-10 items-center gap-1 rounded-lg px-3 text-[10px] text-slate-500 hover:bg-white/[0.04]"><X size={12} />Cancel edit</button>}<button type="submit" disabled={saving || !draft.trim()} className="inline-flex min-h-10 items-center gap-2 rounded-lg border border-nexus-cyan/20 bg-nexus-cyan/[0.05] px-3 text-[10px] text-nexus-cyan disabled:opacity-50">{saving ? <LoaderCircle size={12} className="animate-spin" /> : <Plus size={12} />}{saving ? 'Saving…' : editingId ? 'Save changes' : 'Save information'}</button></div>
      </form>
    </>}
  </div>
}
