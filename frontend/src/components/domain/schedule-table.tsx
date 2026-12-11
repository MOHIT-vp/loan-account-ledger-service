import { formatPaise, percentOf, sumPaise } from '@/lib/money';
import type { Installment } from '@/lib/types';
import { Num, Table, Td, Th } from '@/components/ui/table';
import { InstallmentStatusBadge } from './status';

/** Repayment schedule with a paid-portion bar per instalment (paid amounts are from the API). */
export function ScheduleTable({ rows, preview }: { rows: Installment[]; preview?: boolean }) {
  return (
    <Table>
      <thead>
        <tr>
          <Th>#</Th><Th>Due</Th><Th className="text-right">Principal</Th><Th className="text-right">Interest</Th><Th className="text-right">Instalment</Th>
          {!preview ? <><Th className="hidden md:table-cell">Paid</Th><Th className="text-right">Charges</Th><Th className="text-right">Outstanding</Th><Th>Status</Th></> : null}
        </tr>
      </thead>
      <tbody>
        {rows.map((r) => {
          const paid = sumPaise([r.paidPrincipalPaise, r.paidInterestPaise]);
          const charges = sumPaise([r.overdueInterestAccruedPaise, r.penaltyAccruedPaise]);
          return (
            <tr key={r.seq} className={r.status === 'OVERDUE' ? 'bg-debit-soft/40' : undefined}>
              <Td className="text-ink-faint">{r.seq}</Td>
              <Td className="whitespace-nowrap">{r.dueDate}</Td>
              <Num>{formatPaise(r.principalPaise)}</Num>
              <Num className="text-ink-soft">{formatPaise(r.interestPaise)}</Num>
              <Num className="font-medium">{formatPaise(r.totalPaise)}</Num>
              {!preview ? (
                <>
                  <Td className="hidden min-w-[120px] md:table-cell">
                    <div className="h-1.5 rounded-full bg-paper" title={`${formatPaise(paid)} of ${formatPaise(r.totalPaise)} paid`}>
                      <div className="h-1.5 rounded-full bg-credit" style={{ width: `${percentOf(paid, r.totalPaise)}%` }} />
                    </div>
                    <span className="amount text-[12px] text-ink-faint">{formatPaise(paid)}</span>
                  </Td>
                  <Num className={charges !== '0' ? 'text-late' : 'text-ink-faint'} title="Overdue interest + penalty accrued">{formatPaise(charges)}</Num>
                  <Num>{formatPaise(r.outstandingPaise)}</Num>
                  <Td><InstallmentStatusBadge status={r.status} /></Td>
                </>
              ) : null}
            </tr>
          );
        })}
      </tbody>
    </Table>
  );
}
