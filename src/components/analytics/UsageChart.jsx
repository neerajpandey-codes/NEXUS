import { Image as ImageIcon } from 'lucide-react'
import GlassCard from '../ui/GlassCard.jsx'

const ranges = [7, 30, 90]

export default function UsageChart({ rangeDays, onRangeChange, trend, loading, error, authenticated = true }) {
  const maxCount = Math.max(0, ...((trend?.counts) ?? []))
  const hasActivity = Boolean(trend?.datedInRange)
  const labelStride = rangeDays === 7 ? 1 : rangeDays === 30 ? 5 : 15

  return (
    <GlassCard className="p-4 sm:p-5">
      <div className="mb-5 flex flex-wrap items-start justify-between gap-3">
        <div><h3 className="text-sm font-medium text-slate-100">Image generations over time</h3><p className="mt-1 text-[10px] text-slate-500">Dated records from your server-side image history</p></div>
        <div className="flex rounded-lg border border-nexus-subtle bg-black/10 p-0.5" role="group" aria-label="Image activity date range">
          {ranges.map((days) => <button key={days} type="button" aria-pressed={rangeDays === days} onClick={() => onRangeChange(days)} className={`min-h-10 rounded-md px-2.5 py-2 text-[9px] transition ${rangeDays === days ? 'bg-white/[0.08] text-white' : 'text-slate-500 hover:text-slate-300'}`}>{days} days</button>)}
        </div>
      </div>
      {loading ? <div role="status" className="grid h-48 place-items-center text-xs text-slate-500">Loading dated image activity…</div>
        : error ? <div role="alert" className="grid h-48 place-items-center text-center text-xs text-rose-300">{error}</div>
          : !authenticated ? <div className="grid h-48 place-items-center text-center text-xs text-slate-500">Sign in or continue as a guest to view image activity.</div>
          : !hasActivity ? <div className="grid h-48 place-items-center text-center"><div><ImageIcon className="mx-auto text-slate-600" size={22} /><p className="mt-3 text-xs text-slate-400">No dated image generations in this period</p><p className="mt-1 text-[10px] text-slate-600">Only saved image timestamps are charted.</p></div></div>
            : <div className="flex h-48 items-end gap-1 border-b border-nexus-subtle pb-1 sm:gap-1.5" role="img" aria-label={`${trend.datedInRange} image generations across ${rangeDays} days`}>
              {trend.counts.map((count, index) => {
                const height = maxCount ? Math.max(count ? 5 : 0, (count / maxCount) * 100) : 0
                const showLabel = index % labelStride === 0 || index === trend.labels.length - 1
                return <div key={`${rangeDays}-${index}`} className="flex h-full min-w-0 flex-1 flex-col justify-end" title={`${trend.labels[index]}: ${count} image generations`}>
                  <div className="flex h-full items-end"><div className="w-full rounded-t-sm bg-gradient-to-t from-nexus-purple/60 to-nexus-cyan/75 transition-[height]" style={{ height: `${height}%` }} /></div>
                  <span className={`mt-2 h-3 truncate text-center text-[8px] ${showLabel ? 'text-slate-600' : 'text-transparent'}`}>{trend.labels[index]}</span>
                </div>
              })}
            </div>}
      {!loading && !error && hasActivity && <p className="mt-3 text-[9px] text-slate-600">{trend.datedInRange} dated generations · UTC calendar days</p>}
    </GlassCard>
  )
}
