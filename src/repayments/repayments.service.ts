import { Injectable, Logger } from '@nestjs/common';
import { DeliveryOutcome, Prisma } from '@prisma/client';
import { AuditService } from '../audit/audit.service';
import { ClockService } from '../common/clock.service';
import { dateInTimeZone, formatIsoDate } from '../common/dates';
import { DomainError, notFound } from '../common/errors';
import { toJsonSafe } from '../common/json';
import { parsePaise } from '../common/money';
import { currentContext, type AuthUser } from '../common/request-context';
import { inTransaction, lockLoan, type Tx } from '../common/tx';
import { allocateRepayment } from '../finance/allocation';
import { ACCOUNTS } from '../ledger/accounts';
import { compactJournal } from '../ledger/journal';
import { LedgerService } from '../ledger/ledger.service';
import { loadInstallmentState, toOutstanding } from '../loans/installment-state';
import { PrismaService } from '../prisma/prisma.service';
import { repaymentFingerprint } from './fingerprint';
import { PostRepaymentDto } from './repayments.dto';

export const IDEMPOTENCY_SCOPE = 'REPAYMENT';
const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9._:-]{8,100}$/;
const MAX_CLOCK_SKEW_MS = 5 * 60 * 1000;
const BUSINESS_TZ = 'Asia/Kolkata';

export interface PostRepaymentResult {
  status: number;
  body: unknown;
  replayed: boolean;
  outcome: DeliveryOutcome;
}

@Injectable()
export class RepaymentsService {
  private readonly logger = new Logger(RepaymentsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly ledger: LedgerService,
    private readonly audit: AuditService,
    private readonly clock: ClockService,
  ) {}

  /**
   * Idempotent, concurrency-safe repayment posting. One PostgreSQL transaction:
   *  1. INSERT the idempotency key (ON CONFLICT DO NOTHING). A concurrent request with the same
   *     key blocks on the primary-key index until the first commits or rolls back.
   *     Existing key + same fingerprint -> return the stored response; different fingerprint -> 409.
   *  2. SELECT ... FOR UPDATE on the loan row (locking protocol shared with disbursement/accrual).
   *  3. Same eventId already posted under another key -> return the original result (or 409 if
   *     the payload differs). repayments.external_event_id is UNIQUE as a database backstop.
   *  4. Read derived balances, allocate, post the balanced journal(s), store repayment +
   *     allocations, finalise the idempotency record, write the audit row — then COMMIT.
   * Any failure rolls everything back (including the key), so a retry is always safe.
   */
  async post(loanId: string, idempotencyKey: string | undefined, dto: PostRepaymentDto, user: AuthUser): Promise<PostRepaymentResult> {
    if (!idempotencyKey) throw new DomainError(400, 'IDEMPOTENCY_KEY_REQUIRED', 'Idempotency-Key header is required');
    if (!IDEMPOTENCY_KEY_PATTERN.test(idempotencyKey)) {
      throw new DomainError(400, 'IDEMPOTENCY_KEY_INVALID', 'Idempotency-Key must be 8-100 characters of [A-Za-z0-9._:-]');
    }
    const amount = parsePaise(dto.amountPaise);
    const occurredAt = new Date(dto.occurredAt);
    const receivedAt = this.clock.now();
    const fingerprint = repaymentFingerprint({ loanId, amountPaise: amount, eventId: dto.eventId, occurredAt, reference: dto.reference });

    try {
      if (Number.isNaN(occurredAt.getTime())) throw new DomainError(400, 'INVALID_OCCURRED_AT', 'occurredAt is not a valid timestamp');
      if (occurredAt.getTime() > receivedAt.getTime() + MAX_CLOCK_SKEW_MS) {
        throw new DomainError(422, 'OCCURRED_AT_IN_FUTURE', 'occurredAt cannot be in the future');
      }
      return await inTransaction(this.prisma, (tx) =>
        this.postInTx(tx, { loanId, idempotencyKey, dto, user, amount, occurredAt, receivedAt, fingerprint }),
      );
    } catch (err) {
      const mapped = this.mapError(err);
      await this.logDelivery(this.prisma, {
        externalEventId: dto.eventId ?? null,
        idempotencyKey,
        loanId,
        amountPaise: amount,
        occurredAt: Number.isNaN(occurredAt.getTime()) ? null : occurredAt,
        receivedAt,
        outcome: 'REJECTED',
        httpStatus: mapped instanceof DomainError ? mapped.status : 500,
        errorCode: mapped instanceof DomainError ? mapped.code : 'INTERNAL_ERROR',
      }).catch((logErr) => this.logger.warn(`could not log rejected delivery: ${String(logErr)}`));
      throw mapped;
    }
  }

  private mapError(err: unknown): unknown {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
      return new DomainError(409, 'EVENT_ID_CONFLICT', 'This eventId has already been used for a different repayment');
    }
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2003') {
      return new DomainError(404, 'LOAN_NOT_FOUND', 'Loan not found');
    }
    return err;
  }

  private async postInTx(
    tx: Tx,
    p: { loanId: string; idempotencyKey: string; dto: PostRepaymentDto; user: AuthUser; amount: bigint; occurredAt: Date; receivedAt: Date; fingerprint: string },
  ): Promise<PostRepaymentResult> {
    const { loanId, idempotencyKey, dto, amount, occurredAt, receivedAt, fingerprint } = p;

    // 1. Reserve the idempotency key (blocks while a concurrent holder of the same key is in flight).
    const reserved = await tx.$executeRaw`
      INSERT INTO idempotency_records (scope, key, request_fingerprint, status, response_status, response_body, loan_id)
      VALUES (${IDEMPOTENCY_SCOPE}, ${idempotencyKey}, ${fingerprint}, 'COMPLETED'::"IdempotencyStatus", 102, '{}'::jsonb, ${loanId}::uuid)
      ON CONFLICT (scope, key) DO NOTHING`;
    if (reserved === 0) {
      const existing = await tx.idempotencyRecord.findUniqueOrThrow({ where: { scope_key: { scope: IDEMPOTENCY_SCOPE, key: idempotencyKey } } });
      if (existing.requestFingerprint !== fingerprint) {
        throw new DomainError(409, 'IDEMPOTENCY_KEY_REUSED', 'Idempotency-Key was already used with a different request payload');
      }
      const body = existing.responseBody as { id?: string; outOfOrder?: boolean };
      await this.logDelivery(tx, {
        externalEventId: dto.eventId, idempotencyKey, loanId, amountPaise: amount, occurredAt, receivedAt,
        outcome: 'IDEMPOTENT_REPLAY', httpStatus: existing.responseStatus, repaymentId: body.id ?? null,
      });
      return { status: existing.responseStatus, body, replayed: true, outcome: 'IDEMPOTENT_REPLAY' };
    }

    // 2. Lock the loan before reading anything balance-related.
    const locked = await lockLoan(tx, loanId);
    if (!locked) throw notFound('Loan', loanId);

    // 3. Same business event delivered under a different key?
    const prior = await tx.repayment.findUnique({ where: { externalEventId: dto.eventId } });
    if (prior) {
      if (prior.requestFingerprint !== fingerprint) {
        throw new DomainError(409, 'EVENT_ID_CONFLICT', 'eventId was already posted with a different payload', { repaymentId: prior.id });
      }
      const original = await tx.idempotencyRecord.findUniqueOrThrow({ where: { scope_key: { scope: IDEMPOTENCY_SCOPE, key: prior.idempotencyKey } } });
      await tx.idempotencyRecord.update({
        where: { scope_key: { scope: IDEMPOTENCY_SCOPE, key: idempotencyKey } },
        data: { responseStatus: original.responseStatus, responseBody: original.responseBody as Prisma.InputJsonValue },
      });
      await this.logDelivery(tx, {
        externalEventId: dto.eventId, idempotencyKey, loanId, amountPaise: amount, occurredAt, receivedAt,
        outcome: 'DUPLICATE_EVENT', httpStatus: original.responseStatus, repaymentId: prior.id,
      });
      return { status: original.responseStatus, body: original.responseBody, replayed: true, outcome: 'DUPLICATE_EVENT' };
    }

    // 4. Business validation (under the lock).
    if (locked.status !== 'ACTIVE') {
      throw new DomainError(422, 'LOAN_NOT_ACTIVE', `Repayments can only be posted to ACTIVE loans (loan is ${locked.status})`);
    }
    const loan = await tx.loan.findUniqueOrThrow({ where: { id: loanId } });
    const valueDate = dateInTimeZone(occurredAt, BUSINESS_TZ);
    if (loan.disbursementDate && valueDate.getTime() < loan.disbursementDate.getTime()) {
      throw new DomainError(422, 'OCCURRED_BEFORE_DISBURSEMENT', 'occurredAt is before the loan disbursement date');
    }

    // Out-of-order rule: event time earlier than the latest event time already posted on this loan.
    const [{ max_occurred }] = await tx.$queryRaw<{ max_occurred: Date | null }[]>`
      SELECT MAX(occurred_at) AS max_occurred FROM repayments WHERE loan_id = ${loanId}::uuid`;
    const outOfOrder = max_occurred !== null && occurredAt.getTime() < max_occurred.getTime();

    // 5. Allocate against balances derived from immutable records.
    const states = await loadInstallmentState(tx, loanId);
    const allocation = allocateRepayment(amount, states.map(toOutstanding));
    if (allocation.unallocatedPaise > 0n) {
      throw new DomainError(422, 'OVERPAYMENT', 'Repayment exceeds the total outstanding obligation; overpayments are rejected', {
        amountPaise: amount.toString(),
        totalOutstandingPaise: allocation.totalOutstandingPaise.toString(),
      });
    }

    // 6. Recognise contractual interest not yet recognised for instalments being paid (earlier of due date or collection).
    const stateById = new Map(states.map((s) => [s.id, s]));
    const toRecognise = [...new Set(allocation.allocations.filter((a) => a.component === 'INTEREST').map((a) => a.installmentId))]
      .map((id) => stateById.get(id)!)
      .filter((s) => !s.contractualInterestRecognised && s.scheduledInterestPaise > 0n);
    if (toRecognise.length > 0) {
      const total = toRecognise.reduce((sum, s) => sum + s.scheduledInterestPaise, 0n);
      const recog = await this.ledger.post(tx, {
        type: 'INTEREST_RECOGNITION',
        loanId,
        valueDate,
        description: `Contractual interest recognised on collection (instalments ${toRecognise.map((s) => s.seq).join(',')})`,
        lines: [
          { account: ACCOUNTS.INTEREST_RECEIVABLE, direction: 'DEBIT', amountPaise: total },
          { account: ACCOUNTS.INTEREST_INCOME, direction: 'CREDIT', amountPaise: total },
        ],
      });
      await tx.accrualRecord.createMany({
        data: toRecognise.map((s) => ({
          loanId,
          installmentId: s.id,
          chargeType: 'CONTRACTUAL_INTEREST' as const,
          periodStart: s.dueDate,
          periodEnd: s.dueDate,
          days: 1,
          basePaise: s.scheduledPrincipalPaise,
          rateBps: loan.annualRateBps,
          amountPaise: s.scheduledInterestPaise,
          ledgerTransactionId: recog.id,
        })),
      });
    }

    // 7. Repayment journal: Dr Cash / Cr receivables by component.
    const sumOf = (c: string) => allocation.allocations.filter((a) => a.component === c).reduce((s, a) => s + a.amountPaise, 0n);
    const journal = await this.ledger.post(tx, {
      type: 'REPAYMENT',
      loanId,
      valueDate,
      description: `Repayment ${dto.eventId} on ${loan.loanNumber}`,
      lines: compactJournal([
        { account: ACCOUNTS.CASH, direction: 'DEBIT', amountPaise: amount },
        { account: ACCOUNTS.PENALTY_RECEIVABLE, direction: 'CREDIT', amountPaise: sumOf('PENALTY') },
        { account: ACCOUNTS.INTEREST_RECEIVABLE, direction: 'CREDIT', amountPaise: sumOf('OVERDUE_INTEREST') + sumOf('INTEREST') },
        { account: ACCOUNTS.PRINCIPAL_RECEIVABLE, direction: 'CREDIT', amountPaise: sumOf('PRINCIPAL') },
      ]),
    });

    const repayment = await tx.repayment.create({
      data: {
        loanId,
        externalEventId: dto.eventId,
        idempotencyKey,
        amountPaise: amount,
        occurredAt,
        receivedAt,
        valueDate,
        outOfOrder,
        requestFingerprint: fingerprint,
        reference: dto.reference ?? null,
        ledgerTransactionId: journal.id,
        postedById: p.user.id,
      },
    });
    await tx.repaymentAllocation.createMany({
      data: allocation.allocations.map((a) => ({ repaymentId: repayment.id, installmentId: a.installmentId, component: a.component, amountPaise: a.amountPaise })),
    });

    // 8. Close the loan when every obligation (incl. future contractual interest) is paid.
    const balances = await this.ledger.loanBalances(tx, loanId);
    let loanStatus: string = locked.status;
    if (allocation.totalOutstandingPaise === amount) {
      if (balances.principalPaise !== 0n || balances.interestReceivablePaise !== 0n || balances.penaltyReceivablePaise !== 0n) {
        throw new Error('LEDGER_INVARIANT: loan fully allocated but ledger receivables are not zero');
      }
      await tx.loan.update({ where: { id: loanId }, data: { status: 'CLOSED', closedAt: receivedAt } });
      loanStatus = 'CLOSED';
      await this.audit.record(tx, { action: 'LOAN_CLOSED', entityType: 'Loan', entityId: loanId, before: { status: 'ACTIVE' }, after: { status: 'CLOSED', closedByRepaymentId: repayment.id } });
    }

    const body = toJsonSafe({
      id: repayment.id,
      loanId,
      eventId: dto.eventId,
      idempotencyKey,
      amountPaise: amount,
      occurredAt,
      receivedAt,
      valueDate: formatIsoDate(valueDate),
      outOfOrder,
      ledgerTransactionId: journal.id,
      allocations: allocation.allocations.map((a) => ({ installmentSeq: a.seq, component: a.component, amountPaise: a.amountPaise })),
      loanStatus,
      balancesAfter: {
        principalOutstandingPaise: balances.principalPaise,
        interestReceivablePaise: balances.interestReceivablePaise,
        penaltyReceivablePaise: balances.penaltyReceivablePaise,
      },
    }) as Prisma.InputJsonValue;

    await tx.idempotencyRecord.update({
      where: { scope_key: { scope: IDEMPOTENCY_SCOPE, key: idempotencyKey } },
      data: { responseStatus: 201, responseBody: body },
    });
    await this.logDelivery(tx, {
      externalEventId: dto.eventId, idempotencyKey, loanId, amountPaise: amount, occurredAt, receivedAt,
      outcome: 'POSTED', httpStatus: 201, repaymentId: repayment.id, outOfOrder,
    });
    // Audit row is written last inside the same transaction.
    await this.audit.record(tx, {
      action: 'REPAYMENT_POSTED',
      entityType: 'Repayment',
      entityId: repayment.id,
      after: { loanId, eventId: dto.eventId, amountPaise: amount, outOfOrder, ledgerTransactionId: journal.id, allocations: allocation.allocations },
    });
    return { status: 201, body, replayed: false, outcome: 'POSTED' };
  }

  private async logDelivery(
    db: Tx | PrismaService,
    e: {
      externalEventId: string | null;
      idempotencyKey: string;
      loanId: string;
      amountPaise: bigint | null;
      occurredAt: Date | null;
      receivedAt: Date;
      outcome: DeliveryOutcome;
      httpStatus: number;
      repaymentId?: string | null;
      errorCode?: string;
      outOfOrder?: boolean;
    },
  ): Promise<void> {
    if (!/^[0-9a-f-]{36}$/i.test(e.loanId)) return;
    await db.repaymentEvent.create({
      data: {
        externalEventId: e.externalEventId,
        idempotencyKey: e.idempotencyKey.slice(0, 100),
        loanId: e.loanId,
        amountPaise: e.amountPaise,
        occurredAt: e.occurredAt,
        receivedAt: e.receivedAt,
        outcome: e.outcome,
        outOfOrder: e.outOfOrder ?? false,
        repaymentId: e.repaymentId ?? null,
        httpStatus: e.httpStatus,
        errorCode: e.errorCode ?? null,
        requestId: currentContext()?.requestId ?? null,
      },
    });
  }

  async listForLoan(loanId: string, skip: number, take: number) {
    const [data, total] = await Promise.all([
      this.prisma.repayment.findMany({
        where: { loanId },
        orderBy: [{ receivedAt: 'asc' }, { id: 'asc' }],
        include: { allocations: { include: { installment: { select: { seq: true } } } }, reversal: true },
        skip,
        take,
      }),
      this.prisma.repayment.count({ where: { loanId } }),
    ]);
    return { data, total };
  }

  async search(q: { loanId?: string; reversed?: boolean; outOfOrder?: boolean; eventId?: string }, skip: number, take: number) {
    const where: Prisma.RepaymentWhereInput = {
      ...(q.loanId ? { loanId: q.loanId } : {}),
      ...(q.outOfOrder !== undefined ? { outOfOrder: q.outOfOrder } : {}),
      ...(q.reversed === true ? { reversal: { isNot: null } } : q.reversed === false ? { reversal: { is: null } } : {}),
      ...(q.eventId ? { externalEventId: { startsWith: q.eventId } } : {}),
    };
    const [data, total] = await Promise.all([
      this.prisma.repayment.findMany({
        where,
        orderBy: [{ receivedAt: 'desc' }, { id: 'asc' }],
        include: { reversal: true, loan: { select: { loanNumber: true } } },
        skip,
        take,
      }),
      this.prisma.repayment.count({ where }),
    ]);
    return { data, total };
  }

  async get(id: string) {
    const r = await this.prisma.repayment.findUnique({
      where: { id },
      include: {
        allocations: { include: { installment: { select: { seq: true, dueDate: true } } } },
        ledgerTransaction: { include: { entries: { include: { account: { select: { code: true } } } } } },
        reversal: { include: { ledgerTransaction: { include: { entries: { include: { account: { select: { code: true } } } } } } } },
      },
    });
    if (!r) throw notFound('Repayment', id);
    return r;
  }
}
