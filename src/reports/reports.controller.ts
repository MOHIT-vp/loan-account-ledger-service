import { Controller, Get, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiPropertyOptional, ApiTags } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsInt, IsOptional, IsUUID, Max, Min } from 'class-validator';
import { Roles } from '../auth/roles.decorator';
import { pageArgs, PaginationQuery } from '../common/pagination';
import { ReportsService } from './reports.service';

export class OverdueQuery extends PaginationQuery {
  @ApiPropertyOptional({ minimum: 1, description: 'Only instalments at least this many days past due' })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100000)
  minDaysPastDue?: number;

  @ApiPropertyOptional() @IsOptional() @IsUUID() loanId?: string;
}

@ApiTags('reports')
@ApiBearerAuth()
@Controller({ path: 'reports', version: '1' })
export class ReportsController {
  constructor(private readonly reports: ReportsService) {}

  @Get('portfolio-summary')
  @Roles('LOAN_OFFICER', 'MANAGER', 'AUDITOR')
  @ApiOkResponse({ description: 'Portfolio KPIs computed from the ledger and sub-ledger: loans, receivables, income, collections (30-day series), overdue buckets' })
  summary() {
    return this.reports.portfolioSummary();
  }

  @Get('overdue-installments')
  @Roles('LOAN_OFFICER', 'MANAGER', 'AUDITOR')
  @ApiOkResponse({ description: 'Overdue instalments of ACTIVE loans, most days past due first, with unpaid principal / interest and outstanding charges' })
  async overdue(@Query() q: OverdueQuery) {
    const { skip, take } = pageArgs(q);
    const r = await this.reports.overdueInstallments({ minDaysPastDue: q.minDaysPastDue, loanId: q.loanId, skip, take });
    return { ...r, page: q.page, pageSize: q.pageSize };
  }
}
