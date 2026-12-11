import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { randomBytes } from 'node:crypto';
import { AuditService } from '../audit/audit.service';
import { ClockService } from '../common/clock.service';
import { addDays, formatIsoDate, parseIsoDate } from '../common/dates';
import { DomainError, notFound } from '../common/errors';
import { parsePaise } from '../common/money';
import { inTransaction, lockLoan } from '../common/tx';
import { buildSchedule } from '../finance/schedule';
import { ACCOUNTS } from '../ledger/accounts';
import { LedgerService } from '../ledger/ledger.service';
import { PrismaService } from '../prisma/prisma.service';
import { contractualDue, isFullySettled, loadInstallmentState, toOutstanding } from './installment-state';
import { assertTransition, LoanState } from './loan-state';
import { CreateLoanDto } from './loans.dto';

const MAX_BACKDATE_DAYS = 400;

@Injectable()
export class LoansService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly ledger: LedgerService,
    private readonly audit: AuditService,
    private readonly clock: ClockService,
  ) {}

  async create(dto: CreateLoanDto, userId: string) {
    const principal = parsePaise(dto.principalPaise);
    const isUuid = /^[0-9a-f-]{36}$/i.test(dto.productCode);
    const product = await this.prisma.loanProduct.findFirst({ where: isUuid ? { id: dto.productCode } : { code: dto.productCode } });
    if (!product) throw notFound('LoanProduct', dto.productCode);
    if (!product.active) throw new DomainError(422, 'PRODUCT_INACTIVE', `Product ${product.code} is not active`);
    if (dto.termCount < product.minTerm || dto.termCount > product.maxTerm) {
      throw new DomainError(422, 'TERM_OUT_OF_RANGE', `Term must be between ${product.minTerm} and ${product.maxTerm} for ${product.code}`);
    }
    if (principal < product.minPrincipalPaise || principal > product.maxPrincipalPaise) {
      throw new DomainError(422, 'PRINCIPAL_OUT_OF_RANGE', `Principal must be between ${product.minPrincipalPaise} and ${product.maxPrincipalPaise} paise`);
    }
    const borrower = await this.prisma.borrower.findUnique({ where: { id: dto.borrowerId } });
    if (!borrower) throw notFound('Borrower', dto.borrowerId);

    // Contract snapshot: the loan keeps these terms even if the product changes later.
    const snapshot = {
      productId: product.id,
      productCode: product.code,
      productName: product.name,
      interestMethod: product.interestMethod,
      frequency: product.frequency,
      annualRateBps: product.annualRateBps,
      overdueInterestRateBps: product.overdueInterestRateBps,
      penaltyRateBps: product.penaltyRateBps,
      graceDays: product.graceDays,
      productUpdatedAt: product.updatedAt.toISOString(),
    };
    return inTransaction(this.prisma, async (tx) => {
      const loan = await tx.loan.create({
        data: {
          loanNumber: `LN-${randomBytes(6).toString('hex').toUpperCase()}`,
          borrowerId: borrower.id,
          productId: product.id,
          principalPaise: principal,
          interestMethod: product.interestMethod,
          frequency: product.frequency,
          annualRateBps: product.annualRateBps,
          termCount: dto.termCount,
          overdueInterestRateBps: product.overdueInterestRateBps,
          penaltyRateBps: product.penaltyRateBps,
          graceDays: product.graceDays,
          termsSnapshot: snapshot,
          createdById: userId,
        },
      });
      await this.audit.record(tx, { action: 'LOAN_CREATED', entityType: 'Loan', entityId: loan.id, after: loan });
      return loan;
    });
  }

  /**
   * Disbursement: lock loan -> verify CREATED -> persist schedule -> post
   *   Dr LOAN_PRINCIPAL_RECEIVABLE / Cr CASH_BANK
   * -> CREATED->ACTIVE, all in one DB transaction. A second disbursement is rejected by the
   * status check under the lock and, independently, by the partial unique index
   * `ledger_transactions_one_disbursement_per_loan`.
   */
  async disburse(loanId: string, disbursementDateIso: string | undefined, userId: string) {
    const today = this.clock.today();
    const disbursementDate = disbursementDateIso ? parseIsoDate(disbursementDateIso) : today;
    if (disbursementDate.getTime() > today.getTime()) {
      throw new DomainError(422, 'DISBURSEMENT_DATE_IN_FUTURE', 'Disbursement date cannot be in the future');
    }
    if (disbursementDate.getTime() < addDays(today, -MAX_BACKDATE_DAYS).getTime()) {
      throw new DomainError(422, 'DISBURSEMENT_DATE_TOO_OLD', `Disbursement date cannot be more than ${MAX_BACKDATE_DAYS} days in the past`);
    }
    return inTransaction(this.prisma, async (tx) => {
      const locked = await lockLoan(tx, loanId);
      if (!locked) throw notFound('Loan', loanId);
      if (locked.status !== 'CREATED') {
        throw new DomainError(409, 'LOAN_ALREADY_DISBURSED', `Loan is ${locked.status}; it can only be disbursed once`);
      }
      assertTransition(locked.status as LoanState, 'ACTIVE');
      const before = await tx.loan.findUniqueOrThrow({ where: { id: loanId } });
      const lines = buildSchedule({
        principalPaise: before.principalPaise,
        annualRateBps: before.annualRateBps,
        termCount: before.termCount,
        method: before.interestMethod,
        frequency: before.frequency,
        disbursementDate,
      });
      await tx.scheduleInstallment.createMany({ data: lines.map((l) => ({ loanId, ...l })) });
      const journal = await this.ledger.post(tx, {
        type: 'DISBURSEMENT',
        loanId,
        valueDate: disbursementDate,
        description: `Disbursement of ${before.loanNumber}`,
        lines: [
          { account: ACCOUNTS.PRINCIPAL_RECEIVABLE, direction: 'DEBIT', amountPaise: before.principalPaise },
          { account: ACCOUNTS.CASH, direction: 'CREDIT', amountPaise: before.principalPaise },
        ],
      });
      const after = await tx.loan.update({
        where: { id: loanId },
        data: { status: 'ACTIVE', disbursementDate, disbursedAt: this.clock.now(), disbursedById: userId },
      });
      await this.audit.record(tx, {
        action: 'LOAN_DISBURSED',
        entityType: 'Loan',
        entityId: loanId,
        before: { status: before.status },
        after: { status: after.status, disbursementDate: formatIsoDate(disbursementDate), ledgerTransactionId: journal.id, installments: lines.length },
      });
      return { ...after, ledgerTransactionId: journal.id, installmentCount: lines.length };
    }).catch((err) => {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        throw new DomainError(409, 'LOAN_ALREADY_DISBURSED', 'Loan has already been disbursed');
      }
      throw err;
    });
  }

  async get(loanId: string) {
    const loan = await this.prisma.loan.findUnique({
      where: { id: loanId },
      include: { borrower: { select: { id: true, borrowerCode: true, fullName: true } }, product: { select: { code: true, name: true } } },
    });
    if (!loan) throw notFound('Loan', loanId);
    return loan;
  }

  async schedule(loanId: string) {
    const loan = await this.get(loanId);
    if (loan.status === 'CREATED') {
      const preview = buildSchedule({
        principalPaise: loan.principalPaise,
        annualRateBps: loan.annualRateBps,
        termCount: loan.termCount,
        method: loan.interestMethod,
        frequency: loan.frequency,
        disbursementDate: this.clock.today(),
      });
      return { loanId, status: loan.status, preview: true, note: 'Projected schedule assuming disbursement today; persisted at disbursement.', installments: preview, totals: this.totals(preview) };
    }
    const today = this.clock.today();
    const states = await loadInstallmentState(this.prisma, loanId);
    const installments = states.map((s) => {
      const o = toOutstanding(s);
      const due = contractualDue(s);
      const status = isFullySettled(s) ? 'PAID' : s.dueDate < today && due > 0n ? 'OVERDUE' : s.dueDate <= today ? 'DUE' : s.paidPrincipalPaise + s.paidInterestPaise > 0n ? 'PARTIALLY_PREPAID' : 'UPCOMING';
      return {
        id: s.id,
        seq: s.seq,
        dueDate: formatIsoDate(s.dueDate),
        principalPaise: s.scheduledPrincipalPaise,
        interestPaise: s.scheduledInterestPaise,
        totalPaise: s.scheduledPrincipalPaise + s.scheduledInterestPaise,
        paidPrincipalPaise: s.paidPrincipalPaise,
        paidInterestPaise: s.paidInterestPaise,
        overdueInterestAccruedPaise: s.accruedOverdueInterestPaise,
        overdueInterestPaidPaise: s.paidOverdueInterestPaise,
        penaltyAccruedPaise: s.accruedPenaltyPaise,
        penaltyPaidPaise: s.paidPenaltyPaise,
        outstandingPaise: o.principalPaise + o.interestPaise + o.overdueInterestPaise + o.penaltyPaise,
        status,
      };
    });
    return {
      loanId,
      status: loan.status,
      preview: false,
      interestMethod: loan.interestMethod,
      frequency: loan.frequency,
      installments,
      totals: {
        principalPaise: states.reduce((s, i) => s + i.scheduledPrincipalPaise, 0n),
        interestPaise: states.reduce((s, i) => s + i.scheduledInterestPaise, 0n),
        totalPaise: states.reduce((s, i) => s + i.scheduledPrincipalPaise + i.scheduledInterestPaise, 0n),
      },
    };
  }

  private totals(lines: { principalPaise: bigint; interestPaise: bigint }[]) {
    const principalPaise = lines.reduce((s, l) => s + l.principalPaise, 0n);
    const interestPaise = lines.reduce((s, l) => s + l.interestPaise, 0n);
    return { principalPaise, interestPaise, totalPaise: principalPaise + interestPaise };
  }

  /**
   * Outstanding balance. Ledger-derived figures are the source of truth; the only non-ledger
   * figure is contractual interest not yet due/recognised, which is a contractual amount, not a balance.
   */
  async balance(loanId: string) {
    const loan = await this.get(loanId);
    const ledger = await this.ledger.loanBalances(this.prisma, loanId);
    const states = loan.status === 'CREATED' ? [] : await loadInstallmentState(this.prisma, loanId);
    const unrecognisedInterest = states.filter((s) => !s.contractualInterestRecognised).reduce((sum, s) => sum + s.scheduledInterestPaise - s.paidInterestPaise, 0n);
    const today = this.clock.today();
    const overdue = states.filter((s) => s.dueDate < today && contractualDue(s) > 0n);
    return {
      loanId,
      loanNumber: loan.loanNumber,
      status: loan.status,
      source: 'ledger_entries',
      principalOutstandingPaise: ledger.principalPaise,
      interestReceivablePaise: ledger.interestReceivablePaise,
      penaltyReceivablePaise: ledger.penaltyReceivablePaise,
      totalReceivablePaise: ledger.principalPaise + ledger.interestReceivablePaise + ledger.penaltyReceivablePaise,
      contractualInterestNotYetRecognisedPaise: unrecognisedInterest,
      payoffAmountPaise: ledger.principalPaise + ledger.interestReceivablePaise + ledger.penaltyReceivablePaise + unrecognisedInterest,
      overdueInstallments: overdue.length,
      overdueContractualPaise: overdue.reduce((s, i) => s + contractualDue(i), 0n),
      asOf: formatIsoDate(today),
    };
  }

  async list(where: Prisma.LoanWhereInput, skip: number, take: number) {
    const [data, total] = await Promise.all([
      this.prisma.loan.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        include: { borrower: { select: { fullName: true, borrowerCode: true } }, product: { select: { code: true, name: true } } },
        skip,
        take,
      }),
      this.prisma.loan.count({ where }),
    ]);
    return { data, total };
  }
}
