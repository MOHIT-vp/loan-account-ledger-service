import { Badge } from '@/components/ui/badge';
import type { Installment, LoanStatus } from '@/lib/types';

const LOAN: Record<LoanStatus, { tone: 'blue' | 'green' | 'neutral'; label: string }> = {
  CREATED: { tone: 'neutral', label: 'Awaiting disbursement' },
  ACTIVE: { tone: 'blue', label: 'Active' },
  CLOSED: { tone: 'green', label: 'Closed' },
};
export function LoanStatusBadge({ status }: { status: LoanStatus }) {
  const s = LOAN[status] ?? { tone: 'neutral' as const, label: status };
  return <Badge tone={s.tone}>{s.label}</Badge>;
}

const INST: Record<Installment['status'], { tone: 'green' | 'red' | 'amber' | 'blue' | 'neutral'; label: string }> = {
  PAID: { tone: 'green', label: 'Paid' },
  OVERDUE: { tone: 'red', label: 'Overdue' },
  DUE: { tone: 'amber', label: 'Due' },
  PARTIALLY_PREPAID: { tone: 'blue', label: 'Part paid' },
  UPCOMING: { tone: 'neutral', label: 'Upcoming' },
};
export function InstallmentStatusBadge({ status }: { status: Installment['status'] }) {
  const s = INST[status] ?? { tone: 'neutral' as const, label: status };
  return <Badge tone={s.tone}>{s.label}</Badge>;
}

export function JournalTypeBadge({ type }: { type: string }) {
  const tone = type === 'REVERSAL' ? 'red' : type === 'REPAYMENT' ? 'green' : type === 'DISBURSEMENT' ? 'blue' : 'neutral';
  const label = { DISBURSEMENT: 'Disbursement', REPAYMENT: 'Repayment', INTEREST_RECOGNITION: 'Interest recognised', ACCRUAL: 'Accrual', REVERSAL: 'Reversal' }[type] ?? type;
  return <Badge tone={tone}>{label}</Badge>;
}

export function AuditActionBadge({ action }: { action: string }) {
  const tone = /DENIED|FAILED|RATE_LIMITED|REVERSED/.test(action) ? 'red' : /CLOSED|SUCCEEDED|POSTED|DISBURSED/.test(action) ? 'green' : 'neutral';
  const label = action.charAt(0) + action.slice(1).toLowerCase().replace(/_/g, ' ');
  return <Badge tone={tone}>{label}</Badge>;
}
