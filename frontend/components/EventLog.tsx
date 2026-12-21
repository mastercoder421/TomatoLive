'use client';

import type { ApiLogEntry } from '@/lib/types';

export function EventLog({ entries, onClear }: { entries: ApiLogEntry[]; onClear: () => void }) {
  return (
    <section className="rounded-xl border border-slate-800 bg-slate-900/70 p-4">
      <div className="mb-3 flex items-center justify-between">
        <h2 className="text-sm font-semibold uppercase tracking-wide text-slate-300">
          API Event Log ({entries.length})
        </h2>
        <button
          type="button"
          onClick={onClear}
          className="rounded border border-slate-700 px-2.5 py-1 text-xs text-slate-300 hover:bg-slate-800"
        >
          Clear
        </button>
      </div>
      <div className="max-h-56 overflow-y-auto rounded-lg border border-slate-800 bg-slate-950 font-mono text-xs">
        {entries.length === 0 ? (
          <p className="p-3 text-slate-500">No API calls yet.</p>
        ) : (
          <table className="w-full text-left">
            <thead className="sticky top-0 bg-slate-900 text-slate-400">
              <tr>
                <th className="px-3 py-1.5">Method</th>
                <th className="px-3 py-1.5">Path</th>
                <th className="px-3 py-1.5">Status</th>
                <th className="px-3 py-1.5">Time</th>
              </tr>
            </thead>
            <tbody>
              {entries.map((entry) => {
                const ok = entry.status >= 200 && entry.status < 300;
                return (
                  <tr key={entry.id} className="border-t border-slate-800/70">
                    <td className="px-3 py-1.5 font-semibold text-sky-300">{entry.method}</td>
                    <td className="px-3 py-1.5 text-slate-200">{entry.path}</td>
                    <td
                      className={[
                        'px-3 py-1.5 font-semibold',
                        ok ? 'text-emerald-400' : 'text-rose-400',
                      ].join(' ')}
                    >
                      {entry.status || 'ERR'}
                      {entry.errorCode ? ` (${entry.errorCode})` : ''}
                    </td>
                    <td className="px-3 py-1.5 text-slate-400">{entry.durationMs}ms</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>
    </section>
  );
}
