import { Body, Controller, Get, Headers, Param, ParseUUIDPipe, Post, Query, Res } from '@nestjs/common';
import { ApiBearerAuth, ApiConflictResponse, ApiCreatedResponse, ApiHeader, ApiOkResponse, ApiTags, ApiUnprocessableEntityResponse } from '@nestjs/swagger';
import type { Response } from 'express';
import { CurrentUser } from '../auth/current-user.decorator';
import { Roles } from '../auth/roles.decorator';
import { pageArgs, PaginationQuery } from '../common/pagination';
import type { AuthUser } from '../common/request-context';
import { PostRepaymentDto, RepaymentQuery, ReverseRepaymentDto } from './repayments.dto';
import { RepaymentsService } from './repayments.service';
import { RepaymentReversalsService } from './reversals.service';

@ApiTags('repayments')
@ApiBearerAuth()
@Controller({ version: '1' })
export class RepaymentsController {
  constructor(
    private readonly repayments: RepaymentsService,
    private readonly reversals: RepaymentReversalsService,
  ) {}

  @Post('loans/:loanId/repayments')
  @Roles('LOAN_OFFICER', 'MANAGER')
  @ApiHeader({ name: 'Idempotency-Key', required: true, description: 'Unique key per logical repayment (8-100 chars [A-Za-z0-9._:-]). Retries must reuse it.' })
  @ApiCreatedResponse({ description: 'Repayment posted (or the stored original response replayed, flagged by header Idempotent-Replayed: true)' })
  @ApiConflictResponse({ description: 'IDEMPOTENCY_KEY_REUSED (same key, different payload) or EVENT_ID_CONFLICT' })
  @ApiUnprocessableEntityResponse({ description: 'OVERPAYMENT, LOAN_NOT_ACTIVE, OCCURRED_BEFORE_DISBURSEMENT, OCCURRED_AT_IN_FUTURE' })
  async post(
    @Param('loanId', ParseUUIDPipe) loanId: string,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Body() dto: PostRepaymentDto,
    @CurrentUser() user: AuthUser,
    @Res({ passthrough: true }) res: Response,
  ) {
    const result = await this.repayments.post(loanId, idempotencyKey, dto, user);
    res.status(result.status);
    if (result.replayed) {
      res.setHeader('Idempotent-Replayed', 'true');
      res.setHeader('X-Delivery-Outcome', result.outcome);
    }
    return result.body;
  }

  @Get('loans/:loanId/repayments')
  @Roles('LOAN_OFFICER', 'MANAGER', 'AUDITOR')
  @ApiOkResponse({ description: 'Repayment history (receipt order) with allocations' })
  async list(@Param('loanId', ParseUUIDPipe) loanId: string, @Query() q: PaginationQuery) {
    const { skip, take } = pageArgs(q);
    const { data, total } = await this.repayments.listForLoan(loanId, skip, take);
    return { data, page: q.page, pageSize: q.pageSize, total };
  }

  @Get('repayments')
  @Roles('LOAN_OFFICER', 'MANAGER', 'AUDITOR')
  @ApiOkResponse({ description: 'Repayments across loans, newest first, filterable by loan, reversal and out-of-order flags' })
  async search(@Query() q: RepaymentQuery) {
    const { skip, take } = pageArgs(q);
    const { data, total } = await this.repayments.search(q, skip, take);
    return { data, page: q.page, pageSize: q.pageSize, total };
  }

  @Post('repayments/:id/reversal')
  @Roles('MANAGER')
  @ApiCreatedResponse({ description: 'Repayment reversed: compensating journal posted, allocations released, closed loan reopened if needed' })
  @ApiConflictResponse({ description: 'REPAYMENT_ALREADY_REVERSED' })
  reverse(@Param('id', ParseUUIDPipe) id: string, @Body() dto: ReverseRepaymentDto, @CurrentUser() user: AuthUser) {
    return this.reversals.reverse(id, dto.reason, user);
  }

  @Get('repayments/:id')
  @Roles('LOAN_OFFICER', 'MANAGER', 'AUDITOR')
  @ApiOkResponse({ description: 'One repayment with allocations and its journal entries' })
  get(@Param('id', ParseUUIDPipe) id: string) {
    return this.repayments.get(id);
  }
}
