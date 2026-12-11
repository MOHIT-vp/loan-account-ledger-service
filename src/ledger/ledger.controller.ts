import { Controller, Get, Param, ParseUUIDPipe, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiPropertyOptional, ApiTags } from '@nestjs/swagger';
import { LedgerTransactionType } from '@prisma/client';
import { IsEnum, IsOptional, IsString, IsUUID, MaxLength } from 'class-validator';
import { Roles } from '../auth/roles.decorator';
import { notFound } from '../common/errors';
import { pageArgs, PaginationQuery } from '../common/pagination';
import { PrismaService } from '../prisma/prisma.service';
import { ReconciliationService } from './reconciliation.service';

export class LedgerTxnQuery extends PaginationQuery {
  @ApiPropertyOptional() @IsOptional() @IsUUID() loanId?: string;
  @ApiPropertyOptional({ enum: LedgerTransactionType }) @IsOptional() @IsEnum(LedgerTransactionType) type?: LedgerTransactionType;
}

export class LedgerEntryQuery extends PaginationQuery {
  @ApiPropertyOptional() @IsOptional() @IsUUID() loanId?: string;
  @ApiPropertyOptional({ example: 'CASH_BANK' }) @IsOptional() @IsString() @MaxLength(60) accountCode?: string;
}

export class ReconQuery {
  @ApiPropertyOptional() @IsOptional() @IsUUID() loanId?: string;
}

@ApiTags('ledger')
@ApiBearerAuth()
@Controller({ path: 'ledger', version: '1' })
export class LedgerController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly recon: ReconciliationService,
  ) {}

  @Get('accounts')
  @Roles('MANAGER', 'AUDITOR')
  @ApiOkResponse({ description: 'Chart of accounts' })
  accounts() {
    return this.prisma.ledgerAccount.findMany({ orderBy: { code: 'asc' } });
  }

  @Get('transactions')
  @Roles('MANAGER', 'AUDITOR')
  @ApiOkResponse({ description: 'Paginated journal transactions with their entries' })
  async transactions(@Query() q: LedgerTxnQuery) {
    const where = { ...(q.loanId ? { loanId: q.loanId } : {}), ...(q.type ? { type: q.type } : {}) };
    const [data, total] = await Promise.all([
      this.prisma.ledgerTransaction.findMany({
        where,
        orderBy: [{ postedAt: 'desc' }, { id: 'asc' }],
        include: { entries: { include: { account: { select: { code: true } } }, orderBy: { id: 'asc' } } },
        ...pageArgs(q),
      }),
      this.prisma.ledgerTransaction.count({ where }),
    ]);
    return { data, page: q.page, pageSize: q.pageSize, total };
  }

  @Get('transactions/:id')
  @Roles('MANAGER', 'AUDITOR')
  @ApiOkResponse({ description: 'One journal transaction with entries' })
  async transaction(@Param('id', ParseUUIDPipe) id: string) {
    const txn = await this.prisma.ledgerTransaction.findUnique({
      where: { id },
      include: { entries: { include: { account: { select: { code: true, name: true } } }, orderBy: { id: 'asc' } } },
    });
    if (!txn) throw notFound('LedgerTransaction', id);
    return txn;
  }

  @Get('entries')
  @Roles('MANAGER', 'AUDITOR')
  @ApiOkResponse({ description: 'Paginated ledger entries' })
  async entries(@Query() q: LedgerEntryQuery) {
    const where = {
      ...(q.loanId ? { loanId: q.loanId } : {}),
      ...(q.accountCode ? { account: { code: q.accountCode } } : {}),
    };
    const [data, total] = await Promise.all([
      this.prisma.ledgerEntry.findMany({ where, orderBy: { id: 'desc' }, include: { account: { select: { code: true } } }, ...pageArgs(q) }),
      this.prisma.ledgerEntry.count({ where }),
    ]);
    return { data, page: q.page, pageSize: q.pageSize, total };
  }

  @Get('trial-balance')
  @Roles('MANAGER', 'AUDITOR')
  @ApiOkResponse({ description: 'Per-account debits/credits, global balance and per-journal balance check' })
  trialBalance() {
    return this.recon.trialBalance();
  }

  @Get('reconciliation')
  @Roles('MANAGER', 'AUDITOR')
  @ApiOkResponse({ description: 'Trial balance plus loan-level reconciliation of ledger vs repayments, allocations and accruals' })
  async reconciliation(@Query() q: ReconQuery) {
    const [trialBalance, loans] = await Promise.all([this.recon.trialBalance(), this.recon.loanReconciliation(q.loanId)]);
    return { trialBalance, loans, reconciled: trialBalance.balanced && loans.loansWithMismatches === 0 };
  }
}
