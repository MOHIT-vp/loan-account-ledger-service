export type Component = 'PENALTY' | 'OVERDUE_INTEREST' | 'INTEREST' | 'PRINCIPAL';

/** Allocation order inside one instalment. */
export const COMPONENT_ORDER: readonly Component[] = ['PENALTY', 'OVERDUE_INTEREST', 'INTEREST', 'PRINCIPAL'];

export interface InstallmentOutstanding {
  installmentId: string;
  seq: number;
  dueDate: Date;
  penaltyPaise: bigint;
  overdueInterestPaise: bigint;
  /** Unpaid scheduled (contractual) interest. */
  interestPaise: bigint;
  principalPaise: bigint;
}

export interface Allocation {
  installmentId: string;
  seq: number;
  component: Component;
  amountPaise: bigint;
}

export interface AllocationResult {
  allocations: Allocation[];
  unallocatedPaise: bigint;
  totalOutstandingPaise: bigint;
}

function componentAmount(i: InstallmentOutstanding, c: Component): bigint {
  switch (c) {
    case 'PENALTY':
      return i.penaltyPaise;
    case 'OVERDUE_INTEREST':
      return i.overdueInterestPaise;
    case 'INTEREST':
      return i.interestPaise;
    case 'PRINCIPAL':
      return i.principalPaise;
  }
}

export function totalOutstanding(installments: InstallmentOutstanding[]): bigint {
  let t = 0n;
  for (const i of installments) for (const c of COMPONENT_ORDER) t += componentAmount(i, c);
  return t;
}

/**
 * Payment allocation policy (deterministic):
 *   instalments oldest first (due date, then sequence); within each instalment
 *   penalty -> overdue interest -> contractual interest -> principal.
 * Amounts beyond the total obligation are returned as `unallocatedPaise`; the caller rejects
 * such a repayment as an overpayment (no partial posting).
 */
export function allocateRepayment(amountPaise: bigint, installments: InstallmentOutstanding[]): AllocationResult {
  if (amountPaise <= 0n) throw new RangeError('repayment amount must be positive');
  const ordered = [...installments].sort((a, b) => a.dueDate.getTime() - b.dueDate.getTime() || a.seq - b.seq);
  let remaining = amountPaise;
  const allocations: Allocation[] = [];
  for (const inst of ordered) {
    for (const component of COMPONENT_ORDER) {
      if (remaining === 0n) break;
      const due = componentAmount(inst, component);
      if (due <= 0n) continue;
      const take = due < remaining ? due : remaining;
      allocations.push({ installmentId: inst.installmentId, seq: inst.seq, component, amountPaise: take });
      remaining -= take;
    }
    if (remaining === 0n) break;
  }
  return { allocations, unallocatedPaise: remaining, totalOutstandingPaise: totalOutstanding(installments) };
}
