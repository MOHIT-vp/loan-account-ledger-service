import { formatPaise } from '@/lib/money';

/** 30-day collections as bars. Heights are relative to the largest day; values come from the API. */
export function CollectionsChart({ days }: { days: { date: string; collectedPaise: string; repayments: number }[] }) {
  const max = days.reduce((m, d) => (BigInt(d.collectedPaise) > m ? BigInt(d.collectedPaise) : m), 0n);
  const h = (v: string) => (max === 0n ? 0 : Number((BigInt(v) * 1000n) / max) / 10);
  if (max === 0n) {
    return (
      <div className="grid h-36 place-items-center rounded-md border border-dashed border-rule text-center text-[13px] text-ink-soft">
        No repayments with a value date in the last 30 days.
      </div>
    );
  }
  return (
    <figure>
      <div className="flex h-36 items-end gap-[3px]" role="img" aria-label={`Daily collections over 30 days, highest ${formatPaise(max)}`}>
        {days.map((d) => (
          <div key={d.date} className="group relative flex h-full flex-1 items-end">
            <div className="w-full rounded-t-[2px] bg-ledger/80 group-hover:bg-ledger" style={{ height: `${Math.max(h(d.collectedPaise), d.repayments ? 1.5 : 0)}%` }} />
            <div className="pointer-events-none absolute bottom-full left-1/2 z-10 mb-1 hidden -translate-x-1/2 whitespace-nowrap rounded bg-ink px-2 py-1 text-[11px] text-white group-hover:block">
              {d.date}: {formatPaise(d.collectedPaise)} ({d.repayments})
            </div>
          </div>
        ))}
      </div>
      <figcaption className="mt-1.5 flex justify-between text-[11px] text-ink-faint">
        <span>{days[0]?.date}</span>
        <span>{days.at(-1)?.date}</span>
      </figcaption>
    </figure>
  );
}
