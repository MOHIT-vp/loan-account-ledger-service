import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { AuditService } from '../audit/audit.service';
import { ClockService } from '../common/clock.service';
import { formatIsoDate } from '../common/dates';
import { DomainError, notFound } from '../common/errors';
import { toJsonSafe } from '../common/json';
import { currentContext, type AuthUser } from '../common/request-context';
import { inTransaction, lockLoan, type Tx } from '../common/tx';
import { LedgerService } from '../ledger/ledger.service';
import { PrismaService } from '../prisma/prisma.service';

/**
 * Manager-authorised repayment reversal. One PostgreSQL transaction, under the loan row lock:
 *  1. lock the loan (same protocol as disbursement / repayment / accrual), then re-read the repayment;
 *  2. refuse if already reversed (UNIQUE(repayment_id) is the database backstop);
 *  3. post the compensating REVERSAL journal: the exact mirror of the repayment journal
 *     (Dr receivables by component / Cr Cash); the original entries are never touched;
 *  4. insert the repayment_reversals row: from now on the repayment's allocations no longer
 *     count as paid, so instalment state and outstanding receivables are restored;
 *  5. if the loan was CLOSED it has receivables again and is reopened to ACTIVE
 *     (the lifecycle trigger only allows CLOSED -> ACTIVE with this reversal's id);
 *  6. write the immutable audit row; COMMIT. Any failure rolls everything back.
 * Interest that was recognised when the repayment was collected stays recognised: it is a
 * contractual receivable again (Dr Interest receivable), not reversed income.
 */
@Injectable()
export class RepaymentReversalsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly ledger: LedgerService,
    private readonly audit: AuditService,
    private readonly clock: ClockService,
  ) {}

  async reverse(repaymentId: string, reason: string, user: AuthUser) {
    const trimmed = (reason ?? '').trim();
    if (trimmed.length < 10) throw new DomainError(400, 'REVERSAL_REASON_REQUIRED', 'A reversal reason of at least 10 characters is required');
    const head = await this.prisma.repayment.findUnique({ where: { id: repaymentId }, select: { loanId: true } });
    if (!head) throw notFound('Repayment', repaymentId);
    try {
      return await inTransaction(this.prisma, (tx) => this.reverseInTx(tx, repaymentId, head.loanId, trimmed, user));
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        throw new DomainError(409, 'REPAYMENT_ALREADY_REVERSED', 'This repayment has already been reversed');
      }
      throw err;
    }
  }

  private async reverseInTx(tx: Tx, repaymentId: string, loanId: string, reason: string, user: AuthUser) {
    const locked = await lockLoan(tx, loanId);
    if (!locked) throw notFound('Loan', loanId);
    const repayment = await tx.repayment.findUniqueOrThrow({
      where: { id: repaymentId },
      include: { reversal: true, allocations: { include: { installment: { select: { seq: true } } } } },
    });
    if (repayment.reversal) {
      throw new DomainError(409, 'REPAYMENT_ALREADY_REVERSED', 'This repayment has already been reversed', {
        reversalId: repayment.reversal.id,
        reversedAt: repayment.reversal.reversedAt.toISOString(),
      });
    }
    const today = this.clock.today();
    const journal = await this.ledger.reverse(tx, repayment.ledgerTransactionId, `repayment ${repayment.externalEventId} reversed: ${reason}`, today, {
      viaRepaymentReversal: true,
    });
    const wasClosed = locked.status === 'CLOSED';
    const reversal = await tx.repaymentReversal.create({
      data: {
        repaymentId,
        loanId,
        ledgerTransactionId: journal.id,
        reason,
        reopenedLoan: wasClosed,
        reversedById: user.id,
        requestId: currentContext()?.requestId ?? null,
      },
    });
    if (wasClosed) {
      await tx.loan.update({ where: { id: loanId }, data: { status: 'ACTIVE', closedAt: null, lastReopenReversalId: reversal.id } });
      await this.audit.record(tx, {
        action: 'LOAN_REOPENED',
        entityType: 'Loan',
        entityId: loanId,
        before: { status: 'CLOSED' },
        after: { status: 'ACTIVE', reopenedByReversalId: reversal.id },
      });
    }
    const balances = await this.ledger.loanBalances(tx, loanId);
    const result = {
      id: reversal.id,
      repaymentId,
      loanId,
      eventId: repayment.externalEventId,
      amountPaise: repayment.amountPaise,
      reason,
      reversalLedgerTransactionId: journal.id,
      originalLedgerTransactionId: repayment.ledgerTransactionId,
      valueDate: formatIsoDate(today),
      reversedAt: reversal.reversedAt,
      reversedById: user.id,
      loanReopened: wasClosed,
      loanStatus: wasClosed ? 'ACTIVE' : locked.status,
      reversedAllocations: repayment.allocations.map((a) => ({ installmentSeq: a.installment.seq, component: a.component, amountPaise: a.amountPaise })),
      balancesAfter: {
        principalOutstandingPaise: balances.principalPaise,
        interestReceivablePaise: balances.interestReceivablePaise,
        penaltyReceivablePaise: balances.penaltyReceivablePaise,
      },
    };
    await this.audit.record(tx, {
      action: 'REPAYMENT_REVERSED',
      entityType: 'Repayment',
      entityId: repaymentId,
      before: { status: 'POSTED', ledgerTransactionId: repayment.ledgerTransactionId, loanStatus: locked.status },
      after: { status: 'REVERSED', reason, reversalId: reversal.id, reversalLedgerTransactionId: journal.id, loanStatus: result.loanStatus },
    });
    return toJsonSafe(result);
  }
}
