'use client';

import type { OrderStatus } from '@/lib/types';

const STEPS: readonly OrderStatus[] = [
  'PLACED',
  'ACCEPTED',
  'READY',
  'PICKED_UP',
  'DELIVERED',
];

const LABELS: Record<OrderStatus, string> = {
  PLACED: 'Placed',
  ACCEPTED: 'Accepted',
  READY: 'Ready',
  PICKED_UP: 'Picked up',
  DELIVERED: 'Delivered',
  CANCELLED: 'Cancelled',
};

export function StatusStepper({ status }: { status: OrderStatus | null }) {
  if (status === 'CANCELLED') {
    return (
      <div className="rounded-lg border border-red-500/40 bg-red-950/40 px-4 py-3 text-sm font-medium text-red-300">
        Order CANCELLED
      </div>
    );
  }

  const currentIdx = status ? STEPS.indexOf(status) : -1;

  return (
    <div className="grid grid-cols-5 gap-2">
      {STEPS.map((step, idx) => {
        const completed = currentIdx > idx;
        const active = currentIdx === idx;
        return (
          <div key={step} className="flex flex-col items-center gap-1.5 text-center">
            <div
              className={[
                'flex h-8 w-8 items-center justify-center rounded-full border text-xs font-semibold transition',
                completed
                  ? 'border-emerald-400 bg-emerald-500/20 text-emerald-300'
                  : active
                    ? 'border-rose-400 bg-rose-600 text-white ring-4 ring-rose-500/20'
                    : 'border-slate-700 bg-slate-900 text-slate-500',
              ].join(' ')}
            >
              {completed ? '✓' : idx + 1}
            </div>
            <span
              className={[
                'text-xs font-medium',
                active ? 'text-white' : completed ? 'text-emerald-300' : 'text-slate-500',
              ].join(' ')}
            >
              {LABELS[step]}
            </span>
          </div>
        );
      })}
    </div>
  );
}
