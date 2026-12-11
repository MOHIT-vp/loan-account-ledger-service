import { Body, Controller, Get, HttpCode, Param, ParseUUIDPipe, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiProperty, ApiTags } from '@nestjs/swagger';
import { Roles } from '../auth/roles.decorator';
import { ClockService } from '../common/clock.service';
import { addDays, parseIsoDate } from '../common/dates';
import { pageArgs, PaginationQuery } from '../common/pagination';
import { IsIsoCalendarDate } from '../common/validators';
import { IsOptional } from 'class-validator';
import { PrismaService } from '../prisma/prisma.service';
import { AccrualsService } from './accruals.service';

export class RunAccrualDto {
  @ApiProperty({ required: false, example: '2026-03-31', description: 'Accrue through this date (inclusive). Defaults to yesterday (Asia/Kolkata). Cannot be in the future.' })
  @IsOptional()
  @IsIsoCalendarDate()
  asOfDate?: string;
}

@ApiTags('accruals')
@ApiBearerAuth()
@Controller({ version: '1' })
export class AccrualsController {
  constructor(
    private readonly accruals: AccrualsService,
    private readonly prisma: PrismaService,
    private readonly clock: ClockService,
  ) {}

  @Post('accruals/run')
  @HttpCode(200)
  @Roles('MANAGER')
  @ApiOkResponse({ description: 'Runs the same accrual job as the daily cron, for the given date' })
  run(@Body() dto: RunAccrualDto) {
    const asOf = dto.asOfDate ? parseIsoDate(dto.asOfDate) : addDays(this.clock.today(), -1);
    return this.accruals.run(asOf, 'API');
  }

  @Get('accruals/runs')
  @Roles('MANAGER', 'AUDITOR')
  @ApiOkResponse({ description: 'Accrual run history' })
  async runs(@Query() q: PaginationQuery) {
    const [data, total] = await Promise.all([
      this.prisma.accrualRun.findMany({ orderBy: { startedAt: 'desc' }, ...pageArgs(q) }),
      this.prisma.accrualRun.count(),
    ]);
    return { data, page: q.page, pageSize: q.pageSize, total };
  }

  @Get('loans/:loanId/accruals')
  @Roles('LOAN_OFFICER', 'MANAGER', 'AUDITOR')
  @ApiOkResponse({ description: 'Accrual records of a loan' })
  async forLoan(@Param('loanId', ParseUUIDPipe) loanId: string, @Query() q: PaginationQuery) {
    const where = { loanId };
    const [data, total] = await Promise.all([
      this.prisma.accrualRecord.findMany({ where, orderBy: [{ periodEnd: 'asc' }, { chargeType: 'asc' }], include: { installment: { select: { seq: true } } }, ...pageArgs(q) }),
      this.prisma.accrualRecord.count({ where }),
    ]);
    return { data, page: q.page, pageSize: q.pageSize, total };
  }
}
