import { Body, Controller, Get, HttpCode, Param, ParseUUIDPipe, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiConflictResponse, ApiCreatedResponse, ApiOkResponse, ApiTags } from '@nestjs/swagger';
import { CurrentUser } from '../auth/current-user.decorator';
import { Roles } from '../auth/roles.decorator';
import { pageArgs } from '../common/pagination';
import type { AuthUser } from '../common/request-context';
import { CreateLoanDto, DisburseLoanDto, LoanQuery } from './loans.dto';
import { LoansService } from './loans.service';

@ApiTags('loans')
@ApiBearerAuth()
@Controller({ path: 'loans', version: '1' })
export class LoansController {
  constructor(private readonly loans: LoansService) {}

  @Post()
  @Roles('LOAN_OFFICER', 'MANAGER')
  @ApiCreatedResponse({ description: 'Loan created in status CREATED with a snapshot of product terms' })
  create(@Body() dto: CreateLoanDto, @CurrentUser() user: AuthUser) {
    return this.loans.create(dto, user.id);
  }

  @Get()
  @Roles('LOAN_OFFICER', 'MANAGER', 'AUDITOR')
  @ApiOkResponse({ description: 'Paginated loans' })
  async list(@Query() q: LoanQuery) {
    const { skip, take } = pageArgs(q);
    const search = q.search?.trim();
    const where = {
      ...(q.status ? { status: q.status } : {}),
      ...(q.borrowerId ? { borrowerId: q.borrowerId } : {}),
      ...(search
        ? { OR: [{ loanNumber: { startsWith: search.toUpperCase() } }, { borrower: { fullName: { contains: search, mode: 'insensitive' as const } } }] }
        : {}),
    };
    const { data, total } = await this.loans.list(where, skip, take);
    return { data, page: q.page, pageSize: q.pageSize, total };
  }

  @Get(':id')
  @Roles('LOAN_OFFICER', 'MANAGER', 'AUDITOR')
  @ApiOkResponse({ description: 'Loan with contract terms' })
  get(@Param('id', ParseUUIDPipe) id: string) {
    return this.loans.get(id);
  }

  @Post(':id/disburse')
  @HttpCode(200)
  @Roles('MANAGER')
  @ApiOkResponse({ description: 'Loan disbursed: schedule persisted, journal posted, status ACTIVE' })
  @ApiConflictResponse({ description: 'LOAN_ALREADY_DISBURSED' })
  disburse(@Param('id', ParseUUIDPipe) id: string, @Body() dto: DisburseLoanDto, @CurrentUser() user: AuthUser) {
    return this.loans.disburse(id, dto.disbursementDate, user.id);
  }

  @Get(':id/schedule')
  @Roles('LOAN_OFFICER', 'MANAGER', 'AUDITOR')
  @ApiOkResponse({ description: 'Repayment schedule with derived paid/outstanding amounts per instalment' })
  schedule(@Param('id', ParseUUIDPipe) id: string) {
    return this.loans.schedule(id);
  }

  @Get(':id/balance')
  @Roles('LOAN_OFFICER', 'MANAGER', 'AUDITOR')
  @ApiOkResponse({ description: 'Outstanding balance derived from ledger entries' })
  balance(@Param('id', ParseUUIDPipe) id: string) {
    return this.loans.balance(id);
  }
}
